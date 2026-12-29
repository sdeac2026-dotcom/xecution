import { describe, it, expect, vi } from 'vitest';
import { OMS, VenueError, diffFees, type OmsTransport } from '../src/core/oms';
import { TokenBucket, RateLimiter } from '../src/core/ratelimit';
import { Journal, MemoryStorage } from '../src/core/journal';
import type { ExchangeOrder, Intent, OrderStatus } from '../src/core/types';

function transportMock(over: Partial<OmsTransport> = {}) {
  const calls = { place: [] as unknown[], cancel: [] as unknown[], cancelAll: [] as unknown[] };
  const exchange = new Map<string, ExchangeOrder>();
  const t: OmsTransport = {
    async placeOrder(req) {
      calls.place.push(req);
      const exo: ExchangeOrder = {
        exchangeOrderId: `E${calls.place.length}`,
        clientOrderId: req.clientOrderId,
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        price: req.price ?? '0',
        origQty: req.qty ?? '0',
        executedQty: '0',
        cummulativeQuoteQty: '0',
        status: 'open',
        time: Date.now(),
        updateTime: Date.now(),
        fees: [],
      };
      exchange.set(req.clientOrderId, exo);
      return { exchangeOrderId: exo.exchangeOrderId, status: 'open' };
    },
    async cancelOrder(order) {
      calls.cancel.push(order);
      const exo = exchange.get(order.clientOrderId);
      if (exo) exo.status = 'canceled';
    },
    async cancelAll(symbol) {
      calls.cancelAll.push(symbol);
      for (const exo of exchange.values()) if (!symbol || exo.symbol === symbol) exo.status = 'canceled';
    },
    async queryOrder(order) {
      return exchange.get(order.clientOrderId) ?? null;
    },
    async openOrders(symbol) {
      return [...exchange.values()].filter((e) => e.status !== 'canceled' && e.status !== 'filled' && (!symbol || e.symbol === symbol));
    },
    ...over,
  };
  return { t, calls, exchange };
}

const intent = (over: Partial<Intent> = {}): Intent => ({ strategyId: 'grid', venue: 'binance', symbol: 'BTCUSDT', side: 'buy', type: 'post_only', price: '47000', qty: '0.0004', reason: 'test', ...over });

describe('OMS state machine', () => {
  it('places, acks, and recognises a fill via exchange state', async () => {
    const { t, exchange } = transportMock();
    const oms = new OMS(t, { clientIdFactory: () => 'c1' });
    const events: string[] = [];
    oms.onEvent((e) => events.push(e.kind));
    const order = await oms.submit(intent());
    await vi.waitFor(() => expect(order.status).toBe('open'));
    const exo = exchange.get('c1')!;
    exo.executedQty = '0.0004';
    exo.cummulativeQuoteQty = '18.8';
    exo.status = 'filled';
    exo.updateTime = 123;
    exo.fees = [{ asset: 'BTC', amount: '0.0000004' }];
    await oms.reconcile();
    expect(order.status).toBe('filled');
    expect(order.avgPrice).toBe('47000');
    expect(events).toEqual(expect.arrayContaining(['submit', 'ack', 'fill', 'update']));
    expect(order.fees[0]).toEqual({ asset: 'BTC', amount: '0.0000004' });
  });

  it('splits partial fills into per-fill deltas', async () => {
    const { t, exchange } = transportMock();
    const oms = new OMS(t, { clientIdFactory: () => 'c2' });
    const fills: number[] = [];
    oms.onEvent((e) => {
      if (e.kind === 'fill') fills.push(Number(e.fill.qty));
    });
    const o = await oms.submit(intent());
    await vi.waitFor(() => expect(o.status).toBe('open'));
    const exo = exchange.get('c2')!;
    exo.executedQty = '0.0001';
    exo.cummulativeQuoteQty = '4.7';
    exo.status = 'partial';
    exo.updateTime = 1;
    await oms.reconcile();
    exo.executedQty = '0.0004';
    exo.cummulativeQuoteQty = '18.8';
    exo.status = 'filled';
    exo.updateTime = 2;
    await oms.reconcile();
    expect(fills).toEqual([0.0001, 0.0003]);
    expect(o.status).toBe('filled');
  });

  it('refuses identical resting intents (idempotency net)', async () => {
    const { t, calls } = transportMock();
    const oms = new OMS(t, { clientIdFactory: () => 'same' });
    await oms.submit(intent());
    await vi.waitFor(() => expect(oms.orders.get('same')?.status).toBe('open'));
    const again = await oms.submit(intent());
    expect(again.clientOrderId).toBe('same');
    expect(calls.place.length).toBe(1);
    expect(oms.stats.duplicates).toBe(1);
  });

  it('turns a definitive venue rejection into a rejected order (no retry)', async () => {
    const { t, calls } = transportMock({
      placeOrder: async () => {
        throw new VenueError('insufficient balance', { definitive: true, code: -2010 });
      },
    });
    const oms = new OMS(t);
    const o = await oms.submit(intent());
    await vi.waitFor(() => expect(o.status).toBe('rejected'));
    expect(o.error).toContain('-2010');
    expect(calls.place.length).toBe(0);
  });

  it('marks unknown on transport failure and resolves it by query-before-retry', async () => {
    let fail = true;
    const { t, exchange } = transportMock({
      placeOrder: async (req) => {
        if (fail) throw new Error('socket hang up');
        exchange.set(req.clientOrderId, { exchangeOrderId: 'E9', clientOrderId: req.clientOrderId, symbol: req.symbol, side: req.side, type: req.type, price: '47000', origQty: '0.0004', executedQty: '0', cummulativeQuoteQty: '0', status: 'open', time: 1, updateTime: 1, fees: [] });
        return { exchangeOrderId: 'E9', status: 'open' };
      },
    });
    const oms = new OMS(t, { clientIdFactory: () => 'u1', placeTimeoutMs: 100 });
    const o = await oms.submit(intent());
    await vi.waitFor(() => expect(o.status).toBe('unknown'));
    // Venue never received it → rejected after reconciliation, never retried blindly.
    await oms.reconcile();
    expect(o.status).toBe('rejected');
    // Now a placement that actually lands but times out on the ack.
    fail = false;
    const slow = transportMock({ placeOrder: () => new Promise(() => undefined) });
    const oms2 = new OMS(slow.t, { clientIdFactory: () => 'u2', placeTimeoutMs: 50 });
    const o2 = await oms2.submit(intent());
    await vi.waitFor(() => expect(o2.status).toBe('unknown'));
    slow.exchange.set('u2', { exchangeOrderId: 'E10', clientOrderId: 'u2', symbol: 'BTCUSDT', side: 'buy', type: 'post_only', price: '47000', origQty: '0.0004', executedQty: '0', cummulativeQuoteQty: '0', status: 'open', time: 1, updateTime: 1, fees: [] });
    await oms2.reconcile();
    expect(o2.status).toBe('open');
    expect(oms2.unknown.length).toBe(0);
  });

  it('never transitions out of terminal states', async () => {
    const { t } = transportMock();
    const oms = new OMS(t);
    const o = await oms.submit(intent(), { allowDuplicate: true });
    o.status = 'filled';
    expect(oms.transition(o, 'open', 'late ack')).toBe(false);
    expect(o.status).toBe('filled');
    o.status = 'rejected';
    expect(oms.transition(o, 'filled', 'x')).toBe(false);
  });

  it('cancelAll reconciles every resting order and reports the count', async () => {
    const { t } = transportMock();
    const ids = ['a', 'b', 'c'];
    const oms = new OMS(t, { clientIdFactory: () => ids.shift()! });
    await oms.submit(intent({ price: '46000' }));
    await oms.submit(intent({ price: '47000' }));
    await oms.submit(intent({ price: '48000' }));
    await vi.waitFor(() => expect(oms.resting.length).toBe(3));
    const n = await oms.cancelAll();
    expect(n).toBe(3);
    expect(oms.resting.length).toBe(0);
    expect([...oms.orders.values()].every((o) => o.status === 'canceled')).toBe(true);
  });

  it('computes per-asset fee deltas', () => {
    expect(diffFees([], [{ asset: 'BNB', amount: '0.00001' }])).toEqual([{ asset: 'BNB', amount: '0.00001' }]);
    expect(diffFees([{ asset: 'BNB', amount: '0.00001' }], [{ asset: 'BNB', amount: '0.00003' }])).toEqual([{ asset: 'BNB', amount: '0.00002' }]);
    expect(diffFees([{ asset: 'BNB', amount: '0.00003' }], [{ asset: 'BNB', amount: '0.00003' }])).toEqual([]);
  });
});

describe('Rate limiter with reserved cancel band', () => {
  it('reserves 30% of the bucket for cancels', async () => {
    const now = 1_000_000;
    const b = new TokenBucket({ capacity: 10, intervalMs: 10_000, reserveForCancel: 0.3 }, now);
    expect(b.available('place', now)).toBe(7);
    expect(b.available('cancel', now)).toBe(10);
    for (let i = 0; i < 7; i++) expect(await b.acquire('place', now)).toBe(0);
    // Places are now blocked, cancels still go through.
    expect(b.available('place', now)).toBe(0);
    expect(await b.acquire('cancel', now)).toBe(0);
    expect(b.available('cancel', now)).toBe(2);
  });

  it('refills over the interval', async () => {
    const now = 0;
    const b = new TokenBucket({ capacity: 10, intervalMs: 10_000, reserveForCancel: 0 }, now);
    for (let i = 0; i < 10; i++) await b.acquire('place', now);
    expect(b.available('place', now)).toBe(0);
    expect(b.available('place', 5000)).toBe(5);
    expect(b.available('place', 10_000)).toBe(10);
  });

  it('syncs to venue-reported usage', () => {
    const b = new TokenBucket({ capacity: 6000, intervalMs: 60_000, reserveForCancel: 0.3 }, 0);
    b.syncFromUsage(5990, 0);
    expect(b.available('place', 0)).toBe(0);
    expect(b.available('cancel', 0)).toBe(10);
  });

  it('RateLimiter honours backoff after a 429', async () => {
    const rl = new RateLimiter({});
    rl.noteRateLimitHit(1000);
    const t0 = Date.now();
    await rl.acquire('read');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });
});

describe('Journal hash chain', () => {
  it('chains events and detects tampering', async () => {
    const st = new MemoryStorage();
    const j = new Journal(st, () => 1000);
    await j.load();
    await j.log('NODE_START', { a: 1 });
    await j.log('FILL', { fill: { symbol: 'BTCUSDT' }, strategyId: 'grid' });
    await j.log('ORDER_ACK', { order: { symbol: 'BTCUSDT', side: 'buy', strategyId: 'grid', clientOrderId: 'x1', status: 'open' } });
    expect(j.events.length).toBe(3);
    expect(j.events[1]!.prevHash).toBe(j.events[0]!.hash);
    expect(await j.verify()).toEqual({ ok: true, brokenAt: null, events: 3 });
    // Tamper with the first event's payload.
    j.events[0]!.payload = { a: 2 };
    const v = await j.verify();
    expect(v.ok).toBe(false);
    expect(v.brokenAt).toBe(1);
    // Reload from storage reproduces the log.
    const j2 = new Journal(st, () => 1000);
    await j2.load();
    expect(j2.events.length).toBe(3);
    expect(await j2.verify()).toEqual({ ok: true, brokenAt: null, events: 3 });
  });

  it('serialises concurrent appends in order', async () => {
    const j = new Journal(new MemoryStorage());
    await Promise.all([j.log('INFO', { i: 1 }), j.log('INFO', { i: 2 }), j.log('INFO', { i: 3 }), j.log('INFO', { i: 4 })]);
    expect(j.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(await j.verify()).toMatchObject({ ok: true });
  });

  it('exports a CSV with fills and orders', async () => {
    const j = new Journal(new MemoryStorage());
    await j.log('FILL', { fill: { venue: 'binance', symbol: 'BTCUSDT', side: 'buy', price: '47000', qty: '0.0004', quoteQty: '18.8', fee: '0.0000004', feeAsset: 'BTC', clientOrderId: 'x1' }, strategyId: 'grid' });
    const csv = j.exportCsv();
    expect(csv.split('\n').length).toBe(2);
    expect(csv).toContain('BTCUSDT');
    expect(csv).toContain('grid');
  });
});
