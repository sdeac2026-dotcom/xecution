import { describe, it, expect, vi } from 'vitest';
import { ExecutionNode } from '../src/core/engine';
import { Journal, MemoryStorage } from '../src/core/journal';
import { MemoryKv } from '../src/platform/store';
import { VenueError } from '../src/core/oms';
import type { ExchangeOrder, Order, OrderRequest, OrderStatus, ProbeResult, AccountInfo, Balance, Candle, Credentials, Instrument, MarketEvent, Ticker } from '../src/core/types';
import { enforcePermissionPolicy, type ExchangeAdapter, type OrderAck, type FillHandler, type ConnectionHandler, type AdapterCapabilities } from '../src/exchanges/types';
import { RateLimiter } from '../src/core/ratelimit';

/** In-memory venue: market orders fill at mid ± spread; post-only orders rest until crossed. */
class FakeVenue implements ExchangeAdapter {
  venue = 'binance' as const;
  capabilities: AdapterCapabilities = { wsOrderEntry: true, pushFills: false, deadMansSwitch: 'client', postOnly: true, marketBuyByQuote: true, reportsPermissions: true };
  limiter = new RateLimiter({});
  clockOffsetMs = 0;
  unlocked = false;
  mid = '100';
  spread = '0.1';
  wallet: Balance[] = [{ asset: "USDT", free: "100", locked: "0" }];
  resting = new Map<string, ExchangeOrder>();
  fills: FillHandler[] = [];
  conns: ConnectionHandler[] = [];
  marketHandler?: (ev: MarketEvent) => void;
  placeCalls = 0;
  cancelAllCalls = 0;
  nextId = 1;
  rejectNext: string | null = null;
  rejectCount = 1;
  failNext = false;
  canWithdraw = false;
  instrument: Instrument = { venue: 'binance', symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', stepSize: '0.000001', minQty: '0.000001', minNotional: '5', makerFee: '0.001', takerFee: '0.001' };

  async probe(): Promise<ProbeResult> {
    return { venue: 'binance', ok: true, checks: [], clockOffsetMs: 0 };
  }
  async unlock(creds: Credentials): Promise<AccountInfo> {
    this.unlocked = true;
    void creds;
    const info = await this.accountInfo();
    enforcePermissionPolicy(info, 'binance');
    return info;
  }
  lock(): void {
    this.unlocked = false;
  }
  async accountInfo(): Promise<AccountInfo> {
    return { venue: 'binance', canTrade: true, canWithdraw: this.canWithdraw, canDeposit: true, balances: this.wallet, makerFee: '0.001', takerFee: '0.001' };
  }
  async balances(): Promise<Balance[]> {
    return this.wallet.map((b) => ({ ...b }));
  }
  async loadInstruments(_symbols?: string[]): Promise<Instrument[]> {
    return [this.instrument];
  }
  instruments(): Instrument[] {
    return [this.instrument];
  }
  async watchMarket(_s: string[], onEvent: (ev: MarketEvent) => void): Promise<void> {
    this.marketHandler = onEvent;
  }
  unwatchMarket(): void {}
  async fetchCandles(symbol: string): Promise<Candle[]> {
    return Array.from({ length: 60 }, (_, i) => ({ t: i * 86_400_000, o: 100, h: 101, l: 99, c: 100 + i * 0.1, v: 1 })).map((c) => ({ ...c }));
    void symbol;
  }
  onFill(fn: FillHandler): void {
    this.fills.push(fn);
  }
  onConnection(fn: ConnectionHandler): void {
    this.conns.push(fn);
  }
  isConnected(): boolean {
    return true;
  }
  async placeOrder(req: OrderRequest): Promise<OrderAck> {
    this.placeCalls++;
    if (this.failNext) {
      this.failNext = false;
      throw new Error('socket hang up');
    }
    if (this.rejectNext) {
      const msg = this.rejectNext;
      if (--this.rejectCount <= 0) this.rejectNext = null;
      throw new VenueError(msg, { definitive: true, code: -2010 });
    }
    const id = `E${this.nextId++}`;
    const exo: ExchangeOrder = { exchangeOrderId: id, clientOrderId: req.clientOrderId, symbol: req.symbol, side: req.side, type: req.type, price: req.price ?? this.mid, origQty: req.qty ?? '0', executedQty: '0', cummulativeQuoteQty: '0', status: 'open', time: Date.now(), updateTime: Date.now(), fees: [] };
    if (req.type === 'market') {
      this.fill(exo, req.side === 'buy' ? Number(req.quoteQty) / Number(this.mid) : Number(req.qty), req.side === 'buy' ? Number(this.mid) * 1.001 : Number(this.mid) * 0.999);
    } else {
      this.resting.set(req.clientOrderId, exo);
    }
    return { exchangeOrderId: id, status: exo.status };
  }
  /** Fill an order (fully) at price, updating balances and emitting to fill handlers. */
  fill(exo: ExchangeOrder, qty: number, px: number): void {
    const fee = qty * px * 0.001;
    exo.executedQty = qty.toString();
    exo.cummulativeQuoteQty = (qty * px).toString();
    exo.fees = [{ asset: 'USDT', amount: fee.toString() }];
    exo.status = 'filled';
    exo.updateTime = Date.now();
    const usdt = this.wallet.find((b) => b.asset === 'USDT')!;
    const btcIdx = this.wallet.findIndex((b) => b.asset === 'BTC');
    const btc = btcIdx >= 0 ? this.wallet[btcIdx]! : { asset: 'BTC', free: '0', locked: '0' };
    if (exo.side === 'buy') {
      usdt.free = (Number(usdt.free) - qty * px - fee).toString();
      btc.free = (Number(btc.free) + qty).toString();
    } else {
      usdt.free = (Number(usdt.free) + qty * px - fee).toString();
      btc.free = (Number(btc.free) - qty).toString();
    }
    if (btcIdx < 0) this.wallet.push(btc);
    this.resting.delete(exo.clientOrderId!);
    for (const h of this.fills) h({ ...exo, fees: exo.fees.map((f) => ({ ...f })) });
  }
  async cancelOrder(order: Order): Promise<void> {
    const exo = this.resting.get(order.clientOrderId);
    if (exo) {
      exo.status = 'canceled';
      this.resting.delete(order.clientOrderId);
    }
  }
  async cancelAll(): Promise<void> {
    this.cancelAllCalls++;
    for (const exo of this.resting.values()) exo.status = 'canceled';
    this.resting.clear();
  }
  async queryOrder(order: Pick<Order, 'symbol' | 'clientOrderId' | 'exchangeOrderId'>): Promise<ExchangeOrder | null> {
    const r = this.resting.get(order.clientOrderId);
    if (r) return { ...r };
    // Filled/canceled orders are remembered for a while via the OMS; report "not found" otherwise.
    return null;
  }
  async openOrders(): Promise<ExchangeOrder[]> {
    return [...this.resting.values()].map((o) => ({ ...o }));
  }
  async disconnect(): Promise<void> {}
  /** Simulate a market tick (bookTicker) into the node. */
  tick(mid: string): void {
    this.mid = mid;
    const t: Ticker = { symbol: 'BTCUSDT', bid: (Number(mid) - 0.1).toString(), bidQty: '1', ask: (Number(mid) + 0.1).toString(), askQty: '1', mid, ts: Date.now() };
    this.marketHandler?.({ kind: 'ticker', venue: 'binance', ticker: t });
  }
  /** Simulate the venue filling a resting order (price traded through it). */
  fillResting(clientOrderId: string): void {
    const exo = this.resting.get(clientOrderId);
    if (!exo) throw new Error(`no resting order ${clientOrderId}`);
    this.fill(exo, Number(exo.origQty), Number(exo.price));
  }
}

async function makeNode(venue = new FakeVenue(), timers = { reconcileMs: 50, strategyTimerMs: 50, strategyTickMs: 0, snapshotMs: 20 }) {
  const node = new ExecutionNode({ adapter: venue, journal: new Journal(new MemoryStorage()), kv: new MemoryKv(), timers, deadManAfterMs: 100 });
  await node.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT']);
  return node;
}

describe('ExecutionNode integration', () => {
  it('refuses keys with withdrawal permission', async () => {
    const v = new FakeVenue();
    v.canWithdraw = true;
    const node = new ExecutionNode({ adapter: v, journal: new Journal(new MemoryStorage()), kv: new MemoryKv() });
    await expect(node.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT'])).rejects.toThrow(/withdrawal/);
    expect(node.phase).toBe('locked');
  });

  it('runs a DCA strategy end to end: timer → intent → risk → OMS → venue → fill → journal', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v);
    node.addStrategy('dca', { symbol: 'BTCUSDT', quoteQty: '10', everyHours: 24, takeProfitPct: 1 });
    await node.start();
    expect(node.phase).toBe('running');
    v.tick('100');
    await new Promise((r) => setTimeout(r, 120)); // let the strategy timer fire
    expect(v.placeCalls).toBe(1);
    const snap = node.snapshot();
    expect(snap.recentFills.length).toBe(1);
    expect(snap.recentFills[0]!.side).toBe('buy');
    expect(snap.strategies[0]!.status.buys).toBe(1);
    expect(Number(snap.equity)).toBeLessThan(100.1); // fee paid
    expect(snap.metrics.counters.fills).toBe(1);
    const events = node.journal.events.map((e) => e.type);
    const errors = node.journal.events.filter((e) => e.type === 'ERROR').map((e) => JSON.stringify(e.payload));
    expect(errors, errors.join('\n')).toEqual([]);
    expect(events).toEqual(expect.arrayContaining(['UNLOCK', 'NODE_START', 'INTENT', 'ORDER_SUBMIT', 'FILL', 'BALANCE_SNAPSHOT', 'RECONCILE_OK']));
    expect(await node.journal.verify()).toMatchObject({ ok: true });

    // Price rises 1 % → take-profit sell.
    v.tick('101.6');
    await vi.waitFor(() => expect(node.snapshot().recentFills.length).toBe(2));
    expect(node.snapshot().recentFills[0]!.side).toBe('sell');
    const strategy = [...node.strategies.values()][0]!;
    expect((strategy.state as { sells: number }).sells).toBe(1);

    await node.stop();
    expect(node.phase).toBe('ready');
    expect(v.cancelAllCalls).toBe(0); // nothing was resting
  });

  it('places grid orders, journals rejections, and halts after repeated venue rejections', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 50, strategyTimerMs: 1000, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ orderCooldownMs: 0, maxConsecutiveRejects: 2 });
    node.addStrategy('grid', { symbol: 'BTCUSDT', rangePct: 4, levels: 4, capitalQuote: '40' });
    v.rejectNext = 'Account has insufficient balance';
    v.rejectCount = 99;
    await node.start();
    v.tick('100');
    await vi.waitFor(() => expect(node.snapshot().phase).toBe('halted'));
    expect(node.risk.halted?.reason).toContain('consecutive');
    expect(v.cancelAllCalls).toBeGreaterThanOrEqual(1);
    expect(node.journal.events.some((e) => e.type === 'ORDER_REJECT')).toBe(true);
    expect(node.journal.events.some((e) => e.type === 'NODE_HALT')).toBe(true);
    expect(node.snapshot().strategies[0]!.running).toBe(false);
    // Resume is explicit and restarts strategies that were auto-halted.
    await node.resume();
    expect(node.phase).toBe('running');
    expect(node.snapshot().strategies[0]!.running).toBe(true);
    await node.stop();
  });

  it('a grid buy fill triggers the paired sell, and stop cancels resting orders', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 50, strategyTimerMs: 1000, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ orderCooldownMs: 0 });
    node.addStrategy('grid', { symbol: 'BTCUSDT', rangePct: 4, levels: 4, capitalQuote: '40' });
    await node.start();
    v.tick('100');
    await vi.waitFor(() => expect(node.oms.resting.length).toBeGreaterThan(0));
    const buys = node.oms.resting.filter((o) => o.side === 'buy');
    expect(buys.length).toBeGreaterThan(0);
    expect(buys.every((o) => o.type === 'post_only' && Number(o.price) < 100)).toBe(true);
    const lowest = buys.reduce((a, b) => (Number(a.price) < Number(b.price) ? a : b));
    v.fillResting(lowest.clientOrderId);
    await vi.waitFor(() => expect(node.oms.resting.some((o) => o.side === 'sell')).toBe(true));
    const sell = node.oms.resting.find((o) => o.side === 'sell')!;
    expect(Number(sell.price)).toBeGreaterThan(Number(lowest.price));
    expect(sell.qty).toBe(lowest.qty);
    expect(node.snapshot().recentFills.length).toBe(1);
    await node.stop();
    expect(v.cancelAllCalls).toBe(1);
    expect(node.oms.resting.length).toBe(0);
  });

  it('trips the daily drawdown kill switch on a large adverse move', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 50, strategyTimerMs: 50, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ maxDailyDrawdownPct: '5', orderCooldownMs: 0, maxOrderNotional: '100', maxInventoryQuote: '100' });
    node.addStrategy('dca', { symbol: 'BTCUSDT', quoteQty: '90', takeProfitPct: 2 });
    await node.start();
    v.tick('100');
    await vi.waitFor(() => expect(node.snapshot().recentFills.length).toBe(1));
    expect(node.snapshot().dayStartEquity).toBe('100');
    v.tick('90'); // −10 % on a 90 % position → below −5 %
    await vi.waitFor(() => expect(node.phase).toBe('halted'));
    expect(node.risk.halted?.reason).toContain('daily drawdown');
    await node.stop();
  });

  it('dead-man switch: a long disconnect cancels everything and halts strategies', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 50, strategyTimerMs: 1000, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ orderCooldownMs: 0 });
    node.addStrategy('grid', { symbol: 'BTCUSDT', rangePct: 4, levels: 4, capitalQuote: '40' });
    await node.start();
    v.tick('100');
    await vi.waitFor(() => expect(node.oms.resting.length).toBeGreaterThan(0));
    for (const c of v.conns) c('closed');
    await new Promise((r) => setTimeout(r, 150));
    for (const c of v.conns) c('reconnected');
    await vi.waitFor(() => expect(node.snapshot().counters.deadMan).toBe(1));
    await vi.waitFor(() => expect(node.snapshot().strategies[0]!.running).toBe(false));
    expect(v.cancelAllCalls).toBe(1);
    expect(node.journal.events.some((e) => e.type === 'DEAD_MAN_SWITCH')).toBe(true);
    await node.stop();
  });

  it('a short blip does not trigger the dead-man switch', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 50, strategyTimerMs: 1000, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ orderCooldownMs: 0 });
    node.addStrategy('grid', { symbol: 'BTCUSDT', rangePct: 4, levels: 4, capitalQuote: '40' });
    await node.start();
    v.tick('100');
    await vi.waitFor(() => expect(node.oms.resting.length).toBeGreaterThan(0));
    for (const c of v.conns) c('closed');
    for (const c of v.conns) c('reconnected');
    await new Promise((r) => setTimeout(r, 80));
    expect(node.snapshot().counters.deadMan).toBe(0);
    expect(node.snapshot().strategies[0]!.running).toBe(true);
    await node.stop();
  });

  it('persists strategy configuration across reloads', async () => {
    const v = new FakeVenue();
    const kv = new MemoryKv();
    const node = new ExecutionNode({ adapter: v, journal: new Journal(new MemoryStorage()), kv });
    await node.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT']);
    node.addStrategy('dca', { symbol: 'BTCUSDT', quoteQty: '7' });
    await new Promise((r) => setTimeout(r, 10));
    const node2 = new ExecutionNode({ adapter: v, journal: new Journal(new MemoryStorage()), kv });
    await node2.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT']);
    expect(node2.strategies.size).toBe(1);
    const s = [...node2.strategies.values()][0]!;
    expect(s.kind).toBe('dca');
    expect(s.config.params.quoteQty).toBe('7');
  });

  it('an unknown (timed-out) order blocks new placements until reconciled', async () => {
    const v = new FakeVenue();
    const node = await makeNode(v, { reconcileMs: 30, strategyTimerMs: 1000, strategyTickMs: 0, snapshotMs: 20 });
    node.setRiskLimits({ orderCooldownMs: 0, maxConsecutiveRejects: 10 });
    node.addStrategy('grid', { symbol: 'BTCUSDT', rangePct: 4, levels: 4, capitalQuote: '40' });
    v.failNext = true; // first placement times out at the transport → unknown
    await node.start();
    v.tick('100');
    // While the first order is unknown, every further placement is refused by the risk gate …
    await vi.waitFor(() => expect(node.journal.events.some((e) => e.type === 'RISK_REJECT' && (e.payload as { reason: string }).reason === 'unknown_orders')).toBe(true));
    // … and reconciliation resolves it (venue has no record → rejected), never a blind retry.
    await vi.waitFor(() => expect(node.oms.unknown.length).toBe(0));
    expect(node.journal.events.some((e) => e.type === 'ORDER_REJECT')).toBe(true);
    expect(v.placeCalls).toBe(1);
    await node.stop();
  });
});

it('restores saved strategies before loading instruments so every basket symbol has metadata after a reload', async () => {
  const v = new FakeVenue();
  const kv = new MemoryKv();
  const loaded: string[][] = [];
  const orig = v.loadInstruments.bind(v);
  v.loadInstruments = async (symbols: string[]) => {
    loaded.push(symbols);
    return orig(symbols);
  };
  const first = new ExecutionNode({ adapter: v, journal: new Journal(new MemoryStorage()), kv });
  await first.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT']);
  first.addStrategy('momentum', { basket: 'BTCUSDT,ETHUSDT,SOLUSDT' });
  await new Promise((r) => setTimeout(r, 10));
  const second = new ExecutionNode({ adapter: v, journal: new Journal(new MemoryStorage()), kv });
  await second.unlock({ venue: 'binance', apiKey: 'k', secret: 's', keyType: 'hmac' }, ['BTCUSDT']);
  const last = loaded.at(-1)!;
  expect(last).toEqual(expect.arrayContaining(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']));
});
