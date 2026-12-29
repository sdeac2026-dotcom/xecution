/**
 * Binance Spot adapter.
 *
 *  - Market data: REST (public GET, CORS-enabled) + combined WebSocket streams
 *    (`bookTicker`, `depth@100ms`) with a REST `depth` snapshot per symbol
 *    and Binance's documented U/u diff protocol for continuity.
 *  - Order entry: WebSocket API (`ws-api.binance.com`). Signed REST requests
 *    are impossible from a browser (CORS preflight only allows GET), so the
 *    WS-API is the only browser-native way to trade on Binance.
 *    - HMAC keys: every request is individually signed; fills are polled.
 *    - Ed25519 keys: `session.logon` once, then `userDataStream.subscribe`
 *      gives push fills.
 */
import type {
  AccountInfo,
  Balance,
  Candle,
  Credentials,
  ExchangeOrder,
  Instrument,
  MarketEvent,
  Order,
  OrderRequest,
  OrderStatus,
  ProbeCheckResult,
  ProbeResult,
  Ticker,
  OrdType,
  Fee,
} from '../../core/types';
import { OrderBook } from '../../core/book';
import { RateLimiter } from '../../core/ratelimit';
import { VenueError } from '../../core/oms';
import { num, type AdapterCapabilities, type ConnectionHandler, type ExchangeAdapter, type OrderAck, type FillHandler, enforcePermissionPolicy } from '../types';
import { JsonWsClient, httpJson } from '../http';
import { signParams, signaturePayload, hmacSha256Hex, type ParamValue } from './sign';

const REST = 'https://api.binance.com';
const WS_API = 'wss://ws-api.binance.com:443/ws-api/v3';
const WS_STREAM = 'wss://stream.binance.com:9443/stream?streams=';

const KLINE_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w']);

export function binanceInterval(interval: string): string {
  const map: Record<string, string> = { '1H': '1h', '4H': '4h', '1D': '1d', '15m': '15m', '5m': '5m', '1m': '1m' };
  const v = map[interval] ?? interval;
  if (!KLINE_INTERVALS.has(v)) throw new Error(`unsupported kline interval: ${interval}`);
  return v;
}

function mapStatus(s: string): OrderStatus {
  switch (s) {
    case 'NEW':
    case 'PENDING_NEW':
    case 'PARTIALLY_CANCELED':
    case 'PENDING_CANCEL':
      return 'open';
    case 'PARTIALLY_FILLED':
      return 'partial';
    case 'FILLED':
      return 'filled';
    case 'CANCELED':
      return 'canceled';
    case 'EXPIRED':
    case 'EXPIRED_IN_MATCH':
      return 'expired';
    default:
      return 'rejected';
  }
}

interface RawRateLimit {
  rateLimitType: string;
  interval: string;
  intervalNum: number;
  count: number;
}

/** Errors that are transient (worth retrying after a pause) versus definitive. */
const TRANSIENT_CODES = new Set([-1003, -1021, -1001, -1002, -1006, -1007, -1008]);

function toVenueError(err: unknown): VenueError {
  if (err instanceof VenueError) return err;
  const e = err as Error & { status?: number; body?: { code?: number; msg?: string } };
  const text = e?.message ?? String(err);
  // Parse the JSON blob that JsonWsClient embeds in the message.
  let code: number | undefined;
  let msg = text;
  const m = text.match(/\{"code":(-?\d+),"msg":"(.*)"\}\s*$/);
  if (m) {
    code = Number(m[1]);
    msg = m[2] ?? text;
  }
  const status = e?.status;
  const definitive = typeof status === 'number' && status >= 400 && status < 500 && !(code !== undefined && TRANSIENT_CODES.has(code)) && status !== 429;
  return new VenueError(`binance: ${msg}${code !== undefined ? ` [${code}]` : ''}`, { definitive, code });
}

export class BinanceAdapter implements ExchangeAdapter {
  readonly venue = 'binance' as const;
  readonly capabilities: AdapterCapabilities = {
    wsOrderEntry: true,
    pushFills: false, // becomes true after an Ed25519 session + user data subscription
    postOnly: true,
    marketBuyByQuote: true,
    deadMansSwitch: 'client',
    reportsPermissions: true,
  };
  readonly limiter = new RateLimiter({
    request: { capacity: 6000, intervalMs: 60_000, reserveForCancel: 0.3 },
    order: { capacity: 100, intervalMs: 10_000, reserveForCancel: 0.3 },
  });
  clockOffsetMs = 0;
  readonly unlocked: boolean = false;

  private creds: Credentials | null = null;
  private api = new JsonWsClient({
    url: WS_API,
    name: 'binance-ws-api',
    ping: () => JSON.stringify({ id: 'ping', method: 'ping' }),
    pingIntervalMs: 3 * 60_000,
    onEvent: (msg) => this.onApiEvent(msg),
    onState: (s) => this.notifyConnection(s),
  });
  private stream: JsonWsClient | null = null;
  private books = new Map<string, BookFeed>();
  private instrumentMap = new Map<string, Instrument>();
  private fillHandlers: FillHandler[] = [];
  private connHandlers: ConnectionHandler[] = [];
  private pushActive = false;
  private allowedStp = new Map<string, string[]>();
  private defaultStp = new Map<string, string>();

  // ---------------------------------------------------------------- probe

  async probe(): Promise<ProbeResult> {
    const checks: ProbeCheckResult[] = [];
    let ok = true;
    const add = (c: ProbeCheckResult) => {
      checks.push(c);
      if (!c.ok) ok = false;
    };

    let t0 = performance.now();
    try {
      const r = await httpJson<{ serverTime: number }>(`${REST}/api/v3/time`, { timeoutMs: 8000 });
      const local = Date.now();
      if (r.status !== 200) throw new Error(`status ${r.status}`);
      this.clockOffsetMs = r.json.serverTime - local;
      add({ check: 'rest', ok: true, detail: `REST reachable, server time ${new Date(r.json.serverTime).toISOString()}`, ms: performance.now() - t0 });
      const drift = Math.abs(this.clockOffsetMs);
      add({ check: 'clock', ok: drift < 5000, detail: `clock offset ${this.clockOffsetMs.toFixed(0)} ms (limit ±5000)`, ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'rest', ok: false, detail: `REST failed: ${msg(err)}`, ms: performance.now() - t0 });
      add({ check: 'clock', ok: false, detail: 'skipped (REST unreachable)' });
    }

    t0 = performance.now();
    try {
      // Binance does not whitelist its auth headers for browser preflights, so signed REST is
      // impossible from a page by design. What the architecture needs is that *public* REST data
      // (exchangeInfo, klines, depth snapshots) is readable cross-origin — fetch enforces that.
      const r = await httpJson<unknown>(`${REST}/api/v3/exchangeInfo?symbol=BTCUSDT`, { timeoutMs: 8000 });
      add({
        check: 'cors',
        ok: r.status === 200,
        detail: r.status === 200 ? 'public market data readable from the browser; signed REST is not offered (orders use the WebSocket API)' : `public REST failed (${r.status})`,
        ms: performance.now() - t0,
      });
    } catch (err) {
      add({ check: 'cors', ok: false, detail: `public REST blocked by CORS: ${msg(err)}`, ms: performance.now() - t0 });
    }

    t0 = performance.now();
    try {
      const res = await this.api.request({ method: 'ping' }, 8000);
      const okPing = res['status'] === 200;
      add({ check: 'websocket', ok: okPing, detail: okPing ? 'WebSocket API reachable (order-entry channel)' : 'unexpected ping response', ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'websocket', ok: false, detail: `WebSocket API failed: ${msg(err)}`, ms: performance.now() - t0 });
    }

    t0 = performance.now();
    try {
      await this.loadInstruments(['BTCUSDT']);
      add({ check: 'instruments', ok: this.instrumentMap.size > 0, detail: `${this.instrumentMap.size} instrument(s) loaded (BTCUSDT min notional ${this.instrumentMap.get('BTCUSDT')?.minNotional})`, ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'instruments', ok: false, detail: `exchangeInfo failed: ${msg(err)}` });
    }

    return { venue: 'binance', ok, checks, clockOffsetMs: this.clockOffsetMs };
  }

  // ---------------------------------------------------------------- auth

  async unlock(creds: Credentials): Promise<AccountInfo> {
    this.creds = creds;
    try {
      if (creds.keyType === 'ed25519') {
        const params = await signParams({ apiKey: creds.apiKey }, creds, this.clockOffsetMs);
        await this.api.request({ method: 'session.logon', params }, 10_000);
        this.pushActive = true;
        this.capabilities.pushFills = true;
        // Push fills over the same authenticated session.
        this.api.send({ id: this.nextReqId(), method: 'userDataStream.subscribe', params: { apiKey: creds.apiKey } });
      }
      const info = await this.accountInfo();
      enforcePermissionPolicy(info, 'binance');
      return info;
    } catch (err) {
      this.creds = null;
      this.pushActive = false;
      throw toVenueError(err);
    }
  }

  lock(): void {
    if (!this.creds) return;
    const wasSession = this.creds.keyType === 'ed25519';
    this.creds = null;
    this.pushActive = false;
    this.capabilities.pushFills = false;
    if (wasSession) {
      // Close the authenticated socket so the session dies with the lock.
      void this.api.close().then(() => this.api.connect()).catch(() => undefined);
    }
  }

  get isUnlocked(): boolean {
    return this.creds !== null;
  }

  private reqId = 0;
  private nextReqId(): string {
    return `r${Date.now().toString(36)}${(this.reqId++).toString(36)}`;
  }

  private async signed(method: string, params: Record<string, ParamValue>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    if (!this.creds) throw new VenueError('binance: not unlocked', { definitive: true });
    const isOrder = method === 'order.place' || method === 'order.cancel' || method === 'cancelOpenOrders';
    const isCancel = method === 'order.cancel' || method === 'cancelOpenOrders';
    await this.limiter.acquire(isOrder ? 'order' : 'read', isCancel ? 'cancel' : 'place');
    let params2: Record<string, string>;
    if (this.creds.keyType === 'ed25519' && this.pushActive) {
      params2 = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      params2['timestamp'] = String(Date.now() + this.clockOffsetMs);
    } else {
      params2 = await signParams(params, this.creds, this.clockOffsetMs);
    }
    const t0 = performance.now();
    try {
      const res = await this.api.request({ id: this.nextReqId(), method, params: params2 }, timeoutMs);
      this.absorbRateLimits(res['rateLimits'] as RawRateLimit[] | undefined);
      this.lastRequestMs = performance.now() - t0;
      return res;
    } catch (err) {
      const ve = toVenueError(err);
      if (ve.code === -1021) {
        // Timestamp drift: resync and let the caller retry.
        void this.syncClock();
      }
      if (ve.code === -1003) this.limiter.noteRateLimitHit(2000);
      throw ve;
    }
  }

  lastRequestMs = 0;

  private absorbRateLimits(rl: RawRateLimit[] | undefined): void {
    if (!rl) return;
    for (const r of rl) {
      if (r.interval === 'MINUTE' && r.rateLimitType === 'REQUEST_WEIGHT') this.limiter.sync('request', r.count);
      if (r.interval === 'SECOND' && r.rateLimitType === 'ORDERS') this.limiter.sync('order', r.count);
    }
  }

  async syncClock(): Promise<void> {
    const r = await httpJson<{ serverTime: number }>(`${REST}/api/v3/time`, { timeoutMs: 5000 });
    const local = Date.now();
    this.clockOffsetMs = r.json.serverTime - local;
  }

  // ---------------------------------------------------------------- instruments

  async loadInstruments(symbols: string[]): Promise<Instrument[]> {
    const out: Instrument[] = [];
    // exchangeInfo accepts up to 100 symbols per request.
    for (let i = 0; i < symbols.length; i += 100) {
      const chunk = symbols.slice(i, i + 100);
      const r = await httpJson<{ symbols: RawSymbol[] }>(`${REST}/api/v3/exchangeInfo?symbols=${encodeURIComponent(JSON.stringify(chunk))}`, { timeoutMs: 10_000 });
      if (r.status !== 200) throw new Error(`exchangeInfo ${r.status}`);
      for (const s of r.json.symbols) {
        const inst = parseInstrument(s);
        this.instrumentMap.set(inst.symbol, inst);
        this.allowedStp.set(s.symbol, s.allowedSelfTradePreventionModes ?? []);
        this.defaultStp.set(s.symbol, s.defaultSelfTradePreventionMode ?? 'NONE');
        out.push(inst);
      }
    }
    return out;
  }

  instruments(): Instrument[] {
    return [...this.instrumentMap.values()];
  }

  // ---------------------------------------------------------------- market data

  async watchMarket(symbols: string[], onEvent: (ev: MarketEvent) => void): Promise<void> {
    for (const s of symbols) {
      if (!this.books.has(s)) {
        const feed = new BookFeed(s, onEvent, () => this.snapshot(s));
        this.books.set(s, feed);
      }
    }
    const streams = symbols.map((s) => `${s.toLowerCase()}@bookTicker/${s.toLowerCase()}@depth@100ms`).join('/');
    if (this.stream) {
      await this.stream.close();
    }
    this.stream = new JsonWsClient({
      url: WS_STREAM + streams,
      name: 'binance-market',
      onEvent: (m) => this.onStream(m, onEvent),
      onState: (s) => this.notifyConnection(s),
    });
    await this.stream.connect();
  }

  unwatchMarket(): void {
    void this.stream?.close();
    this.stream = null;
    this.books.clear();
  }

  private onStream(m: Record<string, unknown>, onEvent: (ev: MarketEvent) => void): void {
    const data = (m['data'] as Record<string, unknown> | undefined) ?? m;
    const e = data['e'];
    const symbol = String(data['s'] ?? '');
    if (e === 'depthUpdate') {
      const feed = this.books.get(symbol);
      if (feed) feed.onDepth(data);
    } else if (data['b'] !== undefined && data['a'] !== undefined && symbol && !e) {
      const ticker: Ticker = {
        symbol,
        bid: String(data['b']),
        bidQty: String(data['B']),
        ask: String(data['a']),
        askQty: String(data['A']),
        mid: ((Number(data['b']) + Number(data['a'])) / 2).toString(),
        ts: Number(data['E'] ?? Date.now()),
      };
      const feed = this.books.get(symbol);
      if (feed) feed.onTicker(ticker);
      onEvent({ kind: 'ticker', venue: 'binance', ticker });
    }
  }

  private async snapshot(symbol: string): Promise<void> {
    const feed = this.books.get(symbol);
    if (!feed) return;
    try {
      const r = await httpJson<{ lastUpdateId: number; bids: string[][]; asks: string[][] }>(`${REST}/api/v3/depth?symbol=${symbol}&limit=1000`, { timeoutMs: 8000 });
      if (r.status !== 200) throw new Error(`depth ${r.status}`);
      feed.book.applySnapshot(r.json.bids.map(([p, q]) => [p!, q!]), r.json.asks.map(([p, q]) => [p!, q!]), r.json.lastUpdateId);
      feed.emitBook();
    } catch (err) {
      // Retry shortly; the book stays in `syncing` and diffs keep buffering.
      setTimeout(() => feed.requestResync(), 1000);
    }
  }

  async fetchCandles(symbol: string, interval: string, limit: number): Promise<Candle[]> {
    const iv = binanceInterval(interval);
    const r = await httpJson<(string | number)[][]>(`${REST}/api/v3/klines?symbol=${symbol}&interval=${iv}&limit=${Math.min(1000, limit)}`, { timeoutMs: 10_000 });
    if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`klines ${r.status}`);
    return r.json.map((k) => ({ t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), v: Number(k[5]) }));
  }

  // ---------------------------------------------------------------- trading

  async placeOrder(req: OrderRequest): Promise<OrderAck> {
    const inst = this.instrumentMap.get(req.symbol);
    if (!inst) throw new VenueError(`binance: unknown instrument ${req.symbol}`, { definitive: true });
    const params: Record<string, ParamValue> = { symbol: req.symbol, side: req.side === 'buy' ? 'BUY' : 'SELL' };
    if (req.type === 'market') {
      params['type'] = 'MARKET';
      if (req.side === 'buy') {
        if (!req.quoteQty) throw new VenueError('binance: market buy requires quoteQty', { definitive: true });
        params['quoteOrderQty'] = req.quoteQty;
      } else {
        if (!req.qty) throw new VenueError('binance: market sell requires qty', { definitive: true });
        params['quantity'] = req.qty;
      }
    } else {
      params['type'] = req.type === 'post_only' ? 'LIMIT_MAKER' : 'LIMIT';
      if (req.type === 'limit') params['timeInForce'] = 'GTC';
      params['price'] = req.price;
      params['quantity'] = req.qty;
    }
    params['newClientOrderId'] = req.clientOrderId;
    params['newOrderRespType'] = 'FULL';
    const allowed = this.allowedStp.get(req.symbol) ?? [];
    params['selfTradePreventionMode'] = allowed.includes('EXPIRE_MAKER') ? 'EXPIRE_MAKER' : (this.defaultStp.get(req.symbol) ?? 'NONE');

    const res = await this.signed('order.place', params);
    const result = res['result'] as Record<string, unknown>;
    const exo = orderFromResult(result, req);
    if (num(exo.executedQty) > 0) this.emitFill(exo);
    return { exchangeOrderId: exo.exchangeOrderId, status: exo.status };
  }

  async cancelOrder(order: Order): Promise<void> {
    await this.signed('order.cancel', { symbol: order.symbol, origClientOrderId: order.clientOrderId });
  }

  async cancelAll(symbol?: string): Promise<void> {
    if (symbol) {
      await this.signed('cancelOpenOrders', { symbol });
      return;
    }
    const open = await this.openOrders();
    const symbols = new Set(open.map((o) => o.symbol));
    for (const s of symbols) await this.signed('cancelOpenOrders', { symbol: s });
  }

  async queryOrder(order: Pick<Order, 'symbol' | 'clientOrderId' | 'exchangeOrderId'>): Promise<ExchangeOrder | null> {
    const params: Record<string, ParamValue> = { symbol: order.symbol };
    if (order.clientOrderId && !order.clientOrderId.startsWith('adopted-')) params['origClientOrderId'] = order.clientOrderId;
    else params['orderId'] = order.exchangeOrderId;
    const res = await this.signed('order.status', params);
    const result = res['result'] as Record<string, unknown> | undefined;
    if (!result || result['clientOrderId'] === undefined) return null;
    const exo = orderFromResult(result, order as Order);
    if (num(exo.executedQty) > 0) {
      // order.status carries no fees; myTrades does.
      try {
        const tr = await this.signed('myTrades', { symbol: order.symbol, orderId: exo.exchangeOrderId });
        const trades = (tr['result'] as Array<Record<string, unknown>>) ?? [];
        const fees = new Map<string, number>();
        for (const t of trades) {
          const c = String(t['commission'] ?? '0');
          const a = String(t['commissionAsset'] ?? '');
          fees.set(a, (fees.get(a) ?? 0) + Number(c));
        }
        exo.fees = [...fees].map(([asset, amount]) => ({ asset, amount: amount.toString() }));
      } catch {
        /* fees unknown; OMS will record 0 for this update and correct on the next successful poll */
      }
    }
    return exo;
  }

  async openOrders(symbol?: string): Promise<ExchangeOrder[]> {
    const params: Record<string, ParamValue> = symbol ? { symbol } : {};
    const res = await this.signed('openOrders.status', params);
    const result = (res['result'] as Array<Record<string, unknown>>) ?? [];
    return result.map((r) => orderFromResult(r, { symbol: String(r['symbol']), clientOrderId: String(r['clientOrderId'] ?? ''), side: lower(r['side']), type: typeFromRaw(r) } as Order));
  }

  async balances(): Promise<Balance[]> {
    return (await this.accountInfo()).balances;
  }

  async accountInfo(): Promise<AccountInfo> {
    const res = await this.signed('account.status', {}, 10_000);
    const a = res['result'] as Record<string, unknown>;
    const balances = ((a['balances'] as Array<Record<string, string>>) ?? [])
      .filter((b) => num(b['free']) > 0 || num(b['locked']) > 0)
      .map((b) => ({ asset: String(b['asset']), free: String(b['free']), locked: String(b['locked']) }));
    const cr = a['commissionRates'] as Record<string, string> | undefined;
    const info: AccountInfo = {
      venue: 'binance',
      canTrade: Boolean(a['canTrade']),
      canWithdraw: Boolean(a['canWithdraw']),
      canDeposit: Boolean(a['canDeposit']),
      balances,
      makerFee: cr?.['maker'],
      takerFee: cr?.['taker'],
      accountType: String(a['accountType'] ?? 'SPOT'),
    };
    // Feed the account's fee tier into the instrument table.
    if (cr?.['maker'] && cr?.['taker']) {
      for (const inst of this.instrumentMap.values()) {
        inst.makerFee = cr['maker']!;
        inst.takerFee = cr['taker']!;
      }
    }
    return info;
  }

  onFill(fn: FillHandler): void {
    this.fillHandlers.push(fn);
  }

  onConnection(fn: ConnectionHandler): void {
    this.connHandlers.push(fn);
  }

  isConnected(): boolean {
    return this.api.connected;
  }

  private notifyConnection(state: 'open' | 'closed' | 'reconnected'): void {
    for (const h of this.connHandlers) h(state);
  }

  private emitFill(exo: ExchangeOrder): void {
    for (const h of this.fillHandlers) h({ ...exo, fees: exo.fees.map((f) => ({ ...f })) });
  }

  /** User-data events (Ed25519 sessions): frames with an `event` object. */
  private onApiEvent(msg: Record<string, unknown>): void {
    const ev = msg['event'] as Record<string, unknown> | undefined;
    if (!ev) return;
    if (ev['e'] === 'executionReport') {
      const exo = orderFromExecutionReport(ev);
      if (exo) this.emitFill(exo);
    }
  }

  async disconnect(): Promise<void> {
    await this.api.close();
    await this.stream?.close();
    this.stream = null;
    this.books.clear();
  }
}

// ------------------------------------------------------------------ helpers

interface RawSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  filters: Array<Record<string, string>>;
  allowedSelfTradePreventionModes?: string[];
  defaultSelfTradePreventionMode?: string;
}

function parseInstrument(s: RawSymbol): Instrument {
  const f = Object.fromEntries(s.filters.map((x) => [x['filterType'], x]));
  const notional = f['NOTIONAL'] ?? f['MIN_NOTIONAL'] ?? {};
  return {
    venue: 'binance',
    symbol: s.symbol,
    base: s.baseAsset,
    quote: s.quoteAsset,
    tickSize: f['PRICE_FILTER']?.['tickSize'] ?? '0.01',
    stepSize: f['LOT_SIZE']?.['stepSize'] ?? '0.0001',
    minQty: f['LOT_SIZE']?.['minQty'] ?? '0',
    minNotional: notional['minNotional'] ?? '0',
    makerFee: '0.001',
    takerFee: '0.001',
  };
}

function lower(v: unknown): 'buy' | 'sell' {
  return String(v).toLowerCase() === 'buy' ? 'buy' : 'sell';
}

function typeFromRaw(r: Record<string, unknown>): OrdType {
  const t = String(r['type'] ?? '').toUpperCase();
  if (t === 'MARKET') return 'market';
  if (t === 'LIMIT_MAKER') return 'post_only';
  return 'limit';
}

function feesFromFills(fills: unknown): Fee[] {
  const arr = Array.isArray(fills) ? (fills as Array<Record<string, unknown>>) : [];
  const fees = new Map<string, number>();
  for (const f of arr) {
    const asset = String(f['commissionAsset'] ?? '');
    const amt = num(String(f['commission'] ?? '0'));
    fees.set(asset, (fees.get(asset) ?? 0) + amt);
  }
  return [...fees].map(([asset, amount]) => ({ asset, amount: amount.toString() }));
}

/** Map an order-shaped result (order.place FULL, order.status, openOrders.status) onto ExchangeOrder. */
function orderFromResult(r: Record<string, unknown>, req: Pick<Order, 'symbol' | 'clientOrderId' | 'side' | 'type'>): ExchangeOrder {
  const executedQty = String(r['executedQty'] ?? '0');
  const fees = r['fills'] ? feesFromFills(r['fills']) : [];
  return {
    exchangeOrderId: String(r['orderId'] ?? ''),
    clientOrderId: String(r['clientOrderId'] ?? req.clientOrderId),
    symbol: String(r['symbol'] ?? req.symbol),
    side: r['side'] ? lower(r['side']) : req.side,
    type: typeFromRaw(r),
    price: String(r['price'] ?? '0'),
    origQty: String(r['origQty'] ?? '0'),
    executedQty,
    cummulativeQuoteQty: String(r['cummulativeQuoteQty'] ?? '0'),
    status: mapStatus(String(r['status'] ?? 'NEW')),
    time: num(r['time'] ?? r['transactTime']),
    updateTime: num(r['updateTime'] ?? r['transactTime'] ?? r['workingTime']),
    fees,
  };
}

/** executionReport (user data stream) → ExchangeOrder. Fees are cumulative per commission asset. */
function orderFromExecutionReport(ev: Record<string, unknown>): ExchangeOrder | null {
  const x = String(ev['x'] ?? ''); // execution type
  if (x === 'TRADE_PREVENTION') return null;
  const lastFill = num(String(ev['l'] ?? '0')) > 0;
  const fees: Fee[] = [];
  if (lastFill) {
    const asset = String(ev['N'] ?? '');
    const amount = num(String(ev['n'] ?? '0'));
    // The event reports the fee of *this* fill; cumulative is tracked by the caller (OMS diff).
    // We expose it as cumulative-by-construction: the OMS adds deltas, so we pass the fill fee and let
    // the adapter's per-order ledger accumulate before delivery.
    const ledger = executionFeeLedger.get(String(ev['c'] ?? ''));
    const total = (ledger ?? 0) + amount;
    executionFeeLedger.set(String(ev['c'] ?? ''), total);
    if (asset) fees.push({ asset, amount: total.toString() });
  }
  const z = num(ev['z']);
  const q = num(ev['q']);
  const status: OrderStatus = (() => {
    switch (x) {
      case 'TRADE':
        return q > 0 && z >= q ? 'filled' : 'partial';
      case 'CANCELED':
        return 'canceled';
      case 'EXPIRED':
        return 'expired';
      case 'REJECTED':
        return 'rejected';
      default:
        return 'open';
    }
  })();
  if (status !== 'open' && status !== 'partial') executionFeeLedger.delete(String(ev['c'] ?? ''));
  return {
    exchangeOrderId: String(ev['i'] ?? ''),
    clientOrderId: String(ev['c'] ?? ''),
    symbol: String(ev['s'] ?? ''),
    side: lower(ev['S']),
    type: typeFromRaw({ type: ev['o'] }),
    price: String(ev['P'] ?? '0'),
    origQty: String(ev['q'] ?? '0'),
    executedQty: String(ev['z'] ?? '0'),
    cummulativeQuoteQty: String(ev['Z'] ?? '0'),
    status,
    time: num(ev['O'] ?? ev['E']),
    updateTime: num(ev['E']),
    fees,
  };
}
/** clientOrderId → cumulative commission, reset when an order reaches a terminal state. */
const executionFeeLedger = new Map<string, number>();

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ------------------------------------------------------------------ book feed

/** Per-symbol market data: bookTicker for the touch, depth diffs for the book. */
class BookFeed {
  readonly symbol: string;
  readonly book: OrderBook;
  private onEvent: (ev: MarketEvent) => void;
  private resnapshot: () => Promise<void>;
  private snapshotRequested = false;
  private lastBookEmit = 0;

  constructor(symbol: string, onEvent: (ev: MarketEvent) => void, resnapshot: () => Promise<void>) {
    this.symbol = symbol;
    this.onEvent = onEvent;
    this.resnapshot = resnapshot;
    this.book = new OrderBook(symbol, { maxLevels: 1000 });
    this.book.onGap = (reason) => {
      console.warn(`[binance] ${symbol} book gap: ${reason}; resynchronising`);
      this.book.beginSync();
      this.snapshotRequested = false;
      this.requestResync();
    };
    this.book.beginSync();
  }

  requestResync(): void {
    if (this.snapshotRequested) return;
    this.snapshotRequested = true;
    void this.resnapshot().finally(() => {
      this.snapshotRequested = false;
    });
  }

  onDepth(data: Record<string, unknown>): void {
    const U = num(data['U']);
    const u = num(data['u']);
    const bids = (data['b'] as [string, string][] | undefined) ?? [];
    const asks = (data['a'] as [string, string][] | undefined) ?? [];
    const r = this.book.applyDiff(U, u, bids, asks);
    if (r === 'skipped' && this.book.state === 'syncing') {
      // First diff after (re)subscribe: get a snapshot that precedes buffered diffs.
      this.requestResync();
      return;
    }
    if (r === 'applied') this.throttledEmit();
  }

  onTicker(ticker: Ticker): void {
    // Keep a best bid/ask even while the book is syncing.
    if (!this.book.ready) {
      this.lastTicker = ticker;
      return;
    }
    this.lastTicker = ticker;
  }

  lastTicker: Ticker | null = null;

  private throttledEmit(): void {
    const now = Date.now();
    if (now - this.lastBookEmit < 200) return;
    this.lastBookEmit = now;
    this.emitBook();
  }

  emitBook(): void {
    if (!this.book.ready) return;
    this.onEvent(this.book.toEvent('binance'));
  }
}

export { signaturePayload, hmacSha256Hex };
