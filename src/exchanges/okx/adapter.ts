/**
 * OKX adapter.
 *
 * OKX's REST API reflects the browser origin on CORS preflights and allows
 * all headers, so authenticated REST works directly from a page. Market data
 * comes from the public WebSocket (`tickers`, `books5`); fills are pushed on
 * the private WebSocket after an HMAC `login`.
 *
 * Signing (from the OKX docs): OK-ACCESS-SIGN = Base64(HMAC-SHA256(secret,
 * timestamp + method + requestPath + body)), where `requestPath` includes the
 * query string and `timestamp` is ISO-8601 UTC with milliseconds.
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
  OrdType,
  Fee,
  Ticker,
} from '../../core/types';
import { OrderBook } from '../../core/book';
import { RateLimiter } from '../../core/ratelimit';
import { VenueError } from '../../core/oms';
import { num, type AdapterCapabilities, type ConnectionHandler, type ExchangeAdapter, type FillHandler, type OrderAck, enforcePermissionPolicy } from '../types';
import { JsonWsClient, httpJson } from '../http';

const REST = 'https://www.okx.com';
const WS_PUBLIC = 'wss://ws.okx.com:443/ws/v5/public';
const WS_PRIVATE = 'wss://ws.okx.com:443/ws/v5/private';

const enc = new TextEncoder();

/** Normalise an interval to OKX's bar names (minutes lowercase, hours/days uppercase). */
export function okxBar(interval: string): string {
  const s = interval.toLowerCase();
  if (s.endsWith('h')) return s.slice(0, -1) + 'H';
  if (s.endsWith('d')) return s.slice(0, -1) + 'D';
  if (s.endsWith('w')) return s.slice(0, -1) + 'W';
  return s;
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** ISO-8601 UTC timestamp with millisecond precision, e.g. 2020-12-08T09:08:57.715Z */
export function isoTimestamp(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

/** The OKX signature for a REST request. Exported for tests. */
export async function okxSign(secret: string, timestamp: string, method: string, requestPath: string, body = ''): Promise<string> {
  return hmacB64(secret, timestamp + method.toUpperCase() + requestPath + body);
}

/** Signature for the WebSocket `login` op. */
export async function okxWsLoginSign(secret: string, timestamp: string): Promise<string> {
  return hmacB64(secret, timestamp + 'GET' + '/users/self/verify');
}

async function hmacB64(secret: string, prehash: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(prehash));
  return b64(new Uint8Array(sig));
}

function stateToStatus(state: string): OrderStatus {
  switch (state) {
    case 'live':
      return 'open';
    case 'partially_filled':
      return 'partial';
    case 'filled':
      return 'filled';
    case 'canceled':
      return 'canceled';
    case 'mmp_canceled':
      return 'canceled';
    default:
      return 'rejected';
  }
}

function typeFromOrdType(t: string): OrdType {
  const s = t.toLowerCase();
  if (s === 'market') return 'market';
  if (s === 'post_only') return 'post_only';
  return 'limit';
}

/** OKX error codes that are transient. */
const TRANSIENT_CODES = new Set(['50011', '50013', '50026', '50001']);

export class OkxAdapter implements ExchangeAdapter {
  readonly venue = 'okx' as const;
  readonly capabilities: AdapterCapabilities = {
    wsOrderEntry: false,
    pushFills: true,
    postOnly: true,
    marketBuyByQuote: true,
    deadMansSwitch: 'client',
    reportsPermissions: true,
  };
  readonly limiter = new RateLimiter({
    request: { capacity: 120, intervalMs: 2_000, reserveForCancel: 0.3 },
    order: { capacity: 40, intervalMs: 2_000, reserveForCancel: 0.3 },
  });
  clockOffsetMs = 0;

  private creds: Credentials | null = null;
  private pub: JsonWsClient | null = null;
  private priv: JsonWsClient | null = null;
  private book = new Map<string, OrderBook>();
  private instrumentMap = new Map<string, Instrument>();
  private fillHandlers: FillHandler[] = [];
  private connHandlers: ConnectionHandler[] = [];
  private feeLedger = new Map<string, number>(); // ordId|ccy -> cumulative fee
  private fillsSyncedAt = new Map<string, number>(); // ordId -> accFillSz last synced with /fills
  private reqCounter = 0;

  get unlocked(): boolean {
    return this.creds !== null;
  }

  // ------------------------------------------------------------- probe

  async probe(): Promise<ProbeResult> {
    const checks: ProbeCheckResult[] = [];
    let ok = true;
    const add = (c: ProbeCheckResult) => {
      checks.push(c);
      if (!c.ok) ok = false;
    };
    let t0 = performance.now();
    try {
      const r = await httpJson<{ code: string; data: { ts: string }[] }>(`${REST}/api/v5/public/time`, { timeoutMs: 8000 });
      if (r.status !== 200 || r.json.code !== '0') throw new Error(`status ${r.status} code ${r.json.code}`);
      this.clockOffsetMs = num(r.json.data[0]?.['ts']) - Date.now();
      add({ check: 'rest', ok: true, detail: 'REST reachable', ms: performance.now() - t0 });
      add({ check: 'clock', ok: Math.abs(this.clockOffsetMs) < 25_000, detail: `clock offset ${this.clockOffsetMs.toFixed(0)} ms (OKX limit ±30 s)`, ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'rest', ok: false, detail: `REST failed: ${msg(err)}` });
      add({ check: 'clock', ok: false, detail: 'skipped' });
    }
    t0 = performance.now();
    try {
      const r = await httpJson<unknown>(`${REST}/api/v5/public/time`, {
        headers: { 'OK-ACCESS-KEY': 'probe', 'OK-ACCESS-SIGN': 'probe', 'OK-ACCESS-TIMESTAMP': 'probe', 'OK-ACCESS-PASSPHRASE': 'probe', 'Content-Type': 'application/json' },
        timeoutMs: 8000,
      });
      add({ check: 'cors', ok: r.status === 200, detail: r.status === 200 ? 'browser preflight accepted' : `preflight failed (${r.status})`, ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'cors', ok: false, detail: `preflight failed: ${msg(err)}` });
    }
    t0 = performance.now();
    try {
      const ws = new JsonWsClient({ url: WS_PUBLIC, name: 'okx-probe' });
      await ws.connect();
      await ws.request({ op: 'subscribe', args: [{ channel: 'tickers', instId: 'BTC-USDT' }] }, 8000);
      await ws.close();
      add({ check: 'websocket', ok: true, detail: 'public WebSocket reachable', ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'websocket', ok: false, detail: `WebSocket failed: ${msg(err)}` });
    }
    t0 = performance.now();
    try {
      await this.loadInstruments(['BTC-USDT']);
      const btc = this.instrumentMap.get('BTC-USDT');
      add({ check: 'instruments', ok: Boolean(btc), detail: btc ? `BTC-USDT min size ${btc.minQty} ${btc.base}, tick ${btc.tickSize}` : 'missing BTC-USDT', ms: performance.now() - t0 });
    } catch (err) {
      add({ check: 'instruments', ok: false, detail: `instruments failed: ${msg(err)}` });
    }
    return { venue: 'okx', ok, checks, clockOffsetMs: this.clockOffsetMs };
  }

  // ------------------------------------------------------------- auth

  async unlock(creds: Credentials): Promise<AccountInfo> {
    this.creds = creds;
    try {
      const info = await this.accountInfo();
      enforcePermissionPolicy(info, 'okx');
      await this.connectPrivate();
      return info;
    } catch (err) {
      this.creds = null;
      throw toVenueError(err);
    }
  }

  lock(): void {
    this.creds = null;
    void this.priv?.close();
    this.priv = null;
  }

  private baseHeaders(demo: boolean): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (demo) h['x-simulated-trading'] = '1';
    return h;
  }

  private async request<T = unknown>(
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string | undefined>; body?: Record<string, unknown>; auth?: boolean; kind?: 'read' | 'order'; priority?: 'place' | 'cancel'; timeoutMs?: number } = {},
  ): Promise<T> {
    const needsAuth = opts.auth !== false;
    if (needsAuth && !this.creds) throw new VenueError('okx: not unlocked', { definitive: true });
    const creds = this.creds;
    const query = Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== '');
    const qs = query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v!)}`).join('&');
    const requestPath = path + (qs ? `?${qs}` : '');
    const body = opts.body ? JSON.stringify(opts.body) : '';
    await this.limiter.acquire(opts.kind ?? 'read', opts.priority ?? 'place');
    const ts = isoTimestamp(Date.now() + this.clockOffsetMs);
    const headers = this.baseHeaders(Boolean(creds?.demo));
    if (needsAuth && creds) {
      headers['OK-ACCESS-KEY'] = creds.apiKey;
      headers['OK-ACCESS-SIGN'] = await okxSign(creds.secret, ts, method, requestPath, body);
      headers['OK-ACCESS-TIMESTAMP'] = ts;
      headers['OK-ACCESS-PASSPHRASE'] = creds.passphrase ?? '';
    }
    const r = await httpJson<{ code: string; msg: string; data: T }>(REST + requestPath, { method, headers, body: body || undefined, timeoutMs: opts.timeoutMs ?? 10_000 });
    if (r.status === 429) {
      this.limiter.noteRateLimitHit(2000);
      throw new VenueError('okx: HTTP 429 rate limit', { definitive: false, code: '429' });
    }
    const j = r.json as { code?: string; msg?: string; data?: T } | null;
    const code = j?.code ?? String(r.status);
    const m = j?.msg ?? '';
    if (code !== '0') {
      const definitive = !TRANSIENT_CODES.has(code) && r.status < 500;
      if (code === '50102') {
        // Timestamp outside the ±30 s window: resync for the next attempt.
        void this.syncClock();
      }
      throw new VenueError(`okx: ${m} [${code}]`, { definitive, code });
    }
    return (j?.data ?? ([] as T)) as T;
  }

  async syncClock(): Promise<void> {
    const r = await httpJson<{ data: { ts: string }[] }>(`${REST}/api/v5/public/time`, { timeoutMs: 5000 });
    this.clockOffsetMs = num(r.json.data[0]?.['ts']) - Date.now();
  }

  // ------------------------------------------------------------- instruments & data

  async loadInstruments(symbols: string[]): Promise<Instrument[]> {
    const r = await httpJson<{ code: string; data: RawInstrument[] }>(`${REST}/api/v5/public/instruments?instType=SPOT`, { timeoutMs: 10_000 });
    if (r.status !== 200 || r.json.code !== '0') throw new Error(`instruments ${r.status}`);
    const out: Instrument[] = [];
    for (const d of r.json.data) {
      if (symbols.length && !symbols.includes(d.instId)) continue;
      if (d.state !== 'live') continue;
      const inst: Instrument = {
        venue: 'okx',
        symbol: d.instId,
        base: d.baseCcy,
        quote: d.quoteCcy,
        tickSize: d.tickSz,
        stepSize: d.lotSz,
        minQty: d.minSz,
        minNotional: '0',
        makerFee: '0.0008',
        takerFee: '0.001',
      };
      this.instrumentMap.set(inst.symbol, inst);
      out.push(inst);
    }
    return out;
  }

  instruments(): Instrument[] {
    return [...this.instrumentMap.values()];
  }

  async fetchCandles(symbol: string, interval: string, limit: number): Promise<Candle[]> {
    const bar = okxBar(interval);
    const cap = Math.min(1000, limit);
    // The recent-candles endpoint caps at 300; paginate the history endpoint for deeper windows.
    if (cap <= 300) {
      const data = await this.request<string[][]>('GET', '/api/v5/market/candles', { auth: false, query: { instId: symbol, bar, limit: String(cap) } });
      return toCandles(data);
    }
    const out: string[][] = [];
    let after: string | undefined;
    while (out.length < cap) {
      const n = Math.min(100, cap - out.length);
      const data = await this.request<string[][]>('GET', '/api/v5/market/history-candles', { auth: false, query: { instId: symbol, bar, limit: String(n), after } });
      if (!data.length) break;
      out.unshift(...data);
      after = data[data.length - 1]![0];
      if (data.length < n) break;
    }
    return toCandles(out.slice(-cap));
  }

  async watchMarket(symbols: string[], onEvent: (ev: MarketEvent) => void): Promise<void> {
    if (!this.pub) {
      this.pub = new JsonWsClient({
        url: WS_PUBLIC,
        name: 'okx-public',
        ping: () => 'ping',
        pingIntervalMs: 20_000,
        onEvent: (m) => this.onPublic(m, onEvent),
        onState: (s) => this.notifyConnection(s),
      });
    } else {
      this.pub.setEventHandler((m) => this.onPublic(m, onEvent));
    }
    await this.pub.connect();
    for (const s of symbols) if (!this.book.has(s)) this.book.set(s, new OrderBook(s, { maxLevels: 50 }));
    const args = symbols.flatMap((s) => [{ channel: 'tickers', instId: s }, { channel: 'books5', instId: s }]);
    this.pub.send({ id: `sub${this.reqCounter++}`, op: 'subscribe', args });
  }

  unwatchMarket(): void {
    void this.pub?.close();
    this.pub = null;
    this.book.clear();
  }

  private onPublic(m: Record<string, unknown>, onEvent: (ev: MarketEvent) => void): void {
    if (m['event'] === 'error' || m['event'] === 'notice') return;
    const arg = m['arg'] as { channel: string; instId: string } | undefined;
    const data = m['data'] as Array<Record<string, unknown>> | undefined;
    if (!arg || !data) return;
    const symbol = arg.instId;
    if (arg.channel === 'tickers') {
      const d = data[0]!;
      const ticker: Ticker = {
        symbol,
        bid: String(d['bidPx'] ?? '0'),
        bidQty: String(d['bidSz'] ?? '0'),
        ask: String(d['askPx'] ?? '0'),
        askQty: String(d['askSz'] ?? '0'),
        mid: ((num(d['bidPx']) + num(d['askPx'])) / 2).toString(),
        ts: num(d['ts']),
      };
      onEvent({ kind: 'ticker', venue: 'okx', ticker });
    } else if (arg.channel === 'books5') {
      const d = data[0]!;
      const bids = (d['bids'] as string[][]).map(([p, q]) => [p!, q!] as [string, string]);
      const asks = (d['asks'] as string[][]).map(([p, q]) => [p!, q!] as [string, string]);
      const book = this.book.get(symbol);
      if (!book) return;
      book.applyPartialSnapshot(bids, asks, num(d['ts']));
      if (book.ready) onEvent(book.toEvent('okx', 5));
    }
  }

  // ------------------------------------------------------------- trading

  async placeOrder(req: OrderRequest): Promise<OrderAck> {
    const body: Record<string, unknown> = { instId: req.symbol, tdMode: 'cash', side: req.side, clOrdId: req.clientOrderId };
    if (req.type === 'market') {
      body['ordType'] = 'market';
      if (req.side === 'buy') {
        if (!req.quoteQty) throw new VenueError('okx: market buy requires quoteQty', { definitive: true });
        body['sz'] = req.quoteQty;
        body['tgtCcy'] = 'quote_ccy';
      } else {
        if (!req.qty) throw new VenueError('okx: market sell requires qty', { definitive: true });
        body['sz'] = req.qty;
      }
    } else {
      body['ordType'] = req.type === 'post_only' ? 'post_only' : 'limit';
      body['px'] = req.price;
      body['sz'] = req.qty;
    }
    const data = await this.request<Array<Record<string, unknown>>>('POST', '/api/v5/trade/order', { body, kind: 'order' });
    const d = data[0];
    if (!d) throw new VenueError('okx: empty order response', { definitive: false });
    const scc = String(d['scc'] ?? '0');
    if (scc !== '0') {
      throw new VenueError(`okx: order rejected ${String(d['msg'] ?? '')} [${scc}]`, { definitive: scc !== '50011' && scc !== '50013' && scc !== '50026', code: scc });
    }
    return { exchangeOrderId: String(d['ordId'] ?? ''), status: 'open' };
  }

  async cancelOrder(order: Order): Promise<void> {
    const body = order.clientOrderId && !order.clientOrderId.startsWith('adopted-') ? { instId: order.symbol, clOrdId: order.clientOrderId } : { instId: order.symbol, ordId: order.exchangeOrderId };
    const data = await this.request<Array<Record<string, unknown>>>('POST', '/api/v5/trade/cancel-order', { body, priority: 'cancel' });
    const d = data[0];
    const scc = String(d?.['scc'] ?? '0');
    if (scc !== '0') {
      // 51400 "order not found" / 51402 "order already filled or canceled" are definitive.
      throw new VenueError(`okx: cancel failed ${String(d?.['msg'] ?? '')} [${scc}]`, { definitive: true, code: scc });
    }
  }

  async cancelAll(symbol?: string): Promise<void> {
    await this.request<unknown>('POST', '/api/v5/trade/cancel-all-orders', { body: symbol ? { instId: symbol } : { instType: 'SPOT' }, priority: 'cancel' });
  }

  async queryOrder(order: Pick<Order, 'symbol' | 'clientOrderId' | 'exchangeOrderId'>): Promise<ExchangeOrder | null> {
    const query =
      order.clientOrderId && !order.clientOrderId.startsWith('adopted-') ? { instId: order.symbol, clOrdId: order.clientOrderId } : { instId: order.symbol, ordId: order.exchangeOrderId };
    const data = await this.request<Array<Record<string, unknown>>>('GET', '/api/v5/trade/order', { query });
    const d = data[0];
    if (!d) return null;
    const exo = orderFromOkx(d);
    if (num(exo.executedQty) > 0) await this.hydrateFees(exo);
    return exo;
  }

  async openOrders(symbol?: string): Promise<ExchangeOrder[]> {
    const data = await this.request<Array<Record<string, unknown>>>('GET', '/api/v5/trade/orders-pending', { query: { instType: 'SPOT', instId: symbol } });
    return data.map(orderFromOkx);
  }

  async balances(): Promise<Balance[]> {
    return (await this.accountInfo()).balances;
  }

  async accountInfo(): Promise<AccountInfo> {
    const cfg = await this.request<Array<Record<string, unknown>>>('GET', '/api/v5/account/config');
    const perm = String(cfg[0]?.['perm'] ?? 'read_only');
    const bal = await this.request<Array<{ details?: Array<Record<string, unknown>> }>>('GET', '/api/v5/account/balance');
    const details = bal[0]?.['details'] ?? [];
    const balances = details
      .map((d) => ({ asset: String(d['ccy']), free: String(d['availBal'] ?? d['availEq'] ?? '0'), locked: String(d['frozenBal'] ?? '0') }))
      .filter((b) => num(b.free) > 0 || num(b.locked) > 0);
    return {
      venue: 'okx',
      canTrade: perm === 'trade' || perm === 'withdraw',
      canWithdraw: perm === 'withdraw',
      canDeposit: true,
      balances,
      accountType: `account level ${String(cfg[0]?.['acctLv'] ?? '?')}`,
    };
  }

  /** Fees live on the fills endpoint; cache per order and refresh only when fill size changes. */
  private async hydrateFees(exo: ExchangeOrder): Promise<void> {
    const last = this.fillsSyncedAt.get(exo.exchangeOrderId) ?? -1;
    if (last === num(exo.executedQty)) {
      exo.fees = this.ledgerFees(exo.exchangeOrderId);
      return;
    }
    try {
      const fills = await this.request<Array<Record<string, unknown>>>('GET', '/api/v5/trade/fills', { query: { instId: exo.symbol, ordId: exo.exchangeOrderId } });
      const totals = new Map<string, number>();
      for (const f of fills) {
        const ccy = String(f['feeCcy'] ?? '');
        totals.set(ccy, (totals.get(ccy) ?? 0) + Math.abs(num(f['fee'])));
      }
      for (const [ccy, amt] of totals) this.feeLedger.set(`${exo.exchangeOrderId}|${ccy}`, amt);
      this.fillsSyncedAt.set(exo.exchangeOrderId, num(exo.executedQty));
      exo.fees = this.ledgerFees(exo.exchangeOrderId);
    } catch {
      exo.fees = this.ledgerFees(exo.exchangeOrderId);
    }
  }

  private ledgerFees(ordId: string): Fee[] {
    const out: Fee[] = [];
    for (const [k, v] of this.feeLedger) {
      if (k.startsWith(`${ordId}|`)) out.push({ asset: k.split('|')[1]!, amount: v.toString() });
    }
    return out;
  }

  onFill(fn: FillHandler): void {
    this.fillHandlers.push(fn);
  }

  onConnection(fn: ConnectionHandler): void {
    this.connHandlers.push(fn);
  }

  isConnected(): boolean {
    return this.pub?.connected === true;
  }

  private notifyConnection(state: 'open' | 'closed' | 'reconnected'): void {
    for (const h of this.connHandlers) h(state);
  }

  private async connectPrivate(): Promise<void> {
    if (!this.creds) return;
    const creds = this.creds;
    const login = async () => {
      const ts = isoTimestamp(Date.now() + this.clockOffsetMs);
      const sign = await okxWsLoginSign(creds.secret, ts);
      return this.priv!.request({ op: 'login', args: [{ apiKey: creds.apiKey, passphrase: creds.passphrase ?? '', timestamp: ts, sign }] }, 10_000);
    };
    this.priv = new JsonWsClient({
      url: WS_PRIVATE,
      name: 'okx-private',
      ping: () => 'ping',
      pingIntervalMs: 20_000,
      onEvent: (m) => this.onPrivate(m),
      onState: (s) => {
        this.notifyConnection(s);
        if (s === 'open' || s === 'reconnected') {
          login()
            .then(() => this.priv?.send({ id: `p${this.reqCounter++}`, op: 'subscribe', args: [{ channel: 'orders', instType: 'SPOT' }] }))
            .catch((err) => console.error('[okx] private login failed', err));
        }
      },
    });
    await this.priv.connect();
    await login();
    this.priv.send({ id: `p${this.reqCounter++}`, op: 'subscribe', args: [{ channel: 'orders', instType: 'SPOT' }] });
  }

  private onPrivate(m: Record<string, unknown>): void {
    if (m['event'] === 'error' || m['event'] === 'login' || m['event'] === 'subscribe') return;
    const arg = m['arg'] as { channel: string } | undefined;
    const data = m['data'] as Array<Record<string, unknown>> | undefined;
    if (!arg || !data || arg.channel !== 'orders') return;
    for (const d of data) {
      const exo = orderFromOkx(d);
      const fillSz = num(d['fillSz']);
      if (fillSz > 0) {
        const ccy = String(d['fillFeeCcy'] ?? '');
        const k = `${exo.exchangeOrderId}|${ccy}`;
        this.feeLedger.set(k, (this.feeLedger.get(k) ?? 0) + Math.abs(num(d['fillFee'])));
      }
      if (isTerminal(exo.status)) this.fillsSyncedAt.set(exo.exchangeOrderId, num(exo.executedQty));
      exo.fees = this.ledgerFees(exo.exchangeOrderId);
      for (const h of this.fillHandlers) h({ ...exo, fees: exo.fees.map((f) => ({ ...f })) });
    }
  }

  async disconnect(): Promise<void> {
    await this.pub?.close();
    await this.priv?.close();
    this.pub = null;
    this.priv = null;
    this.book.clear();
  }
}

function isTerminal(s: OrderStatus): boolean {
  return s === 'filled' || s === 'canceled' || s === 'expired' || s === 'rejected';
}

interface RawInstrument {
  instId: string;
  baseCcy: string;
  quoteCcy: string;
  tickSz: string;
  lotSz: string;
  minSz: string;
  state: string;
}

function toCandles(data: string[][]): Candle[] {
  return data.map((k) => ({ t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]) })).reverse();
}

function orderFromOkx(d: Record<string, unknown>): ExchangeOrder {
  return {
    exchangeOrderId: String(d['ordId'] ?? ''),
    clientOrderId: String(d['clOrdId'] ?? ''),
    symbol: String(d['instId'] ?? ''),
    side: String(d['side'] ?? 'buy') as 'buy' | 'sell',
    type: typeFromOrdType(String(d['ordType'] ?? 'limit')),
    price: String(d['px'] ?? '0'),
    origQty: String(d['sz'] ?? '0'),
    executedQty: String(d['accFillSz'] ?? '0'),
    cummulativeQuoteQty: (num(d['accFillSz']) * num(d['avgPx'])).toString(),
    status: stateToStatus(String(d['state'] ?? 'live')),
    time: num(d['cTime'] ?? d['uTime']),
    updateTime: num(d['uTime'] ?? d['cTime']),
    fees: [],
  };
}

function toVenueError(err: unknown): VenueError {
  if (err instanceof VenueError) return err;
  return new VenueError(`okx: ${msg(err)}`, { definitive: false });
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
