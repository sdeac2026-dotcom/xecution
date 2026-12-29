import { describe, it, expect } from 'vitest';
import { floorToStep, roundPrice, decimalsOf, meetsMinNotional, bpsDiff, notional, formatStep, pctOf } from '../src/core/decimal';
import { OrderBook } from '../src/core/book';
import { RiskGate, equityQuote } from '../src/core/risk';
import type { Instrument, Intent } from '../src/core/types';
import { DEFAULT_RISK_LIMITS } from '../src/core/types';

const BTC: Instrument = {
  venue: 'binance',
  symbol: 'BTCUSDT',
  base: 'BTC',
  quote: 'USDT',
  tickSize: '0.01000000',
  stepSize: '0.00001000',
  minQty: '0.00001000',
  minNotional: '5.00000000',
  makerFee: '0.001',
  takerFee: '0.001',
};

describe('decimal', () => {
  it('derives precision from step strings', () => {
    expect(decimalsOf('0.00100000')).toBe(3);
    expect(decimalsOf('0.01')).toBe(2);
    expect(decimalsOf('1')).toBe(0);
    expect(decimalsOf('0.00000001')).toBe(8);
    expect(decimalsOf('1e-7')).toBe(7);
  });

  it('floors quantities to the lot step without floating point drift', () => {
    expect(floorToStep('0.0004199999', '0.00001000')).toBe('0.00041');
    expect(floorToStep('0.1', '0.1')).toBe('0.1');
    expect(floorToStep('0.3', '0.1')).toBe('0.3'); // 0.3/0.1 is exactly 3 in decimal, not 2.999…
    expect(floorToStep('1.9999999999', '0.001')).toBe('1.999');
  });

  it('rounds prices to the tick in the requested direction', () => {
    expect(roundPrice('47940.456', '0.01', 'nearest')).toBe('47940.46');
    expect(roundPrice('47940.456', '0.01', 'down')).toBe('47940.45');
    expect(roundPrice('47940.451', '0.01', 'up')).toBe('47940.46');
    expect(roundPrice('47940.4', '0.1', 'nearest')).toBe('47940.4');
  });

  it('formats with the step precision and never uses exponent notation', () => {
    expect(formatStep('1e-7', '0.00000001')).toBe('0.00000010');
    expect(formatStep('1e-8', '0.00000001')).toBe('0.00000001');
    expect(notional('47940.39', '0.00001')).toBe('0.4794039');
  });

  it('applies the venue minimum notional', () => {
    expect(meetsMinNotional('47940', '0.0001', '5')).toBe(false);
    expect(meetsMinNotional('47940', '0.0002', '5')).toBe(true);
    expect(meetsMinNotional('1', '0.001', '0')).toBe(true);
  });

  it('computes basis-point deviations and percentages', () => {
    expect(bpsDiff('101', '100')).toBeCloseTo(100);
    expect(bpsDiff('99', '100')).toBeCloseTo(-100);
    expect(pctOf('20', '25')).toBe('5');
  });
});

describe('OrderBook — Binance diff protocol', () => {
  it('applies the documented snapshot/diff rules', () => {
    const book = new OrderBook('BTCUSDT');
    let gaps = 0;
    book.onGap = () => gaps++;
    book.beginSync();
    // Buffered while the snapshot is in flight; must overlap the snapshot boundary (U <= last+1 <= u).
    expect(book.applyDiff(150, 160, [['100', '1']], [])).toBe('skipped');
    book.applySnapshot([['99', '2'], ['98', '3']], [['101', '1'], ['102', '4']], 157);
    expect(book.state).toBe('ready');
    expect(book.bestBid![0]).toBe('100'); // buffered diff was applied on top
    expect(book.lastSeq).toBe(160);
    // Rule 4: u <= lastUpdateId is dropped.
    expect(book.applyDiff(150, 157, [], [])).toBe('skipped');
    // Rule 6: continuity from the previous u.
    expect(book.applyDiff(161, 161, [['100', '0']], [['101', '2']])).toBe('applied');
    expect(book.bestBid![0]).toBe('99');
    expect(book.bestAsk![1]).toBe('2');
    expect(book.lastSeq).toBe(161);
    // Gap → stale + callback.
    expect(book.applyDiff(163, 163, [], [])).toBe('gap');
    expect(book.state).toBe('stale');
    expect(gaps).toBe(1);
    expect(book.ready).toBe(false);
  });

  it('computes mid, microprice and imbalance', () => {
    const book = new OrderBook('X');
    book.applySnapshot([['100', '3'], ['99', '2']], [['101', '1'], ['102', '4']], 1);
    expect(book.mid).toBe('100.5');
    // microprice = (100*1 + 101*3)/4 = 100.75 → skewed toward the side with less size? No: toward the heavier bid.
    expect(book.microprice()).toBeCloseTo(100.75);
    // top(2): bids 3+2=5, asks 1+4=5 → 0 imbalance over 2 levels; over 1 level: (3-1)/(3+1)=0.5
    expect(book.obi(1)).toBeCloseTo(0.5);
    expect(book.obi(2)).toBeCloseTo(0);
  });

  it('handles OKX prevSeqId/seqId continuity', () => {
    const book = new OrderBook('BTC-USDT');
    let gapReason = '';
    book.onGap = (r) => (gapReason = r);
    book.applyOkx(undefined, 10, [['100', '1']], [['101', '1']]);
    expect(book.applyOkx(10, 11, [['100', '2']], [['101', '1']])).toBe('applied');
    expect(book.applyOkx(12, 13, [], [])).toBe('gap');
    expect(gapReason).toContain('seq gap');
    expect(book.state).toBe('stale');
  });

  it('detects partial snapshots going backwards', () => {
    const book = new OrderBook('X');
    book.applyPartialSnapshot([['1', '1']], [['2', '1']], 100);
    expect(book.applyPartialSnapshot([['1', '1']], [['2', '1']], 99)).toBe('gap');
  });
});

describe('RiskGate', () => {
  const ctx = (over: Partial<Parameters<RiskGate['check']>[1]> = {}) => ({
    instrument: BTC,
    mid: '48000',
    inventoryQuote: '0',
    equity: '20',
    dayStartEquity: '20',
    consecutiveRejects: 0,
    now: 1_000_000,
    ...over,
  });
  const intent = (over: Partial<Intent> = {}): Intent => ({ strategyId: 'grid', venue: 'binance', symbol: 'BTCUSDT', side: 'buy', type: 'post_only', price: '47000', qty: '0.0004', reason: 'test', ...over });

  it('passes a sane order and enforces cooldown between placements', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, orderCooldownMs: 1000 });
    expect(g.check(intent(), ctx()).ok).toBe(true);
    const second = g.check(intent({ price: '46900' }), ctx({ now: 1_000_500 }));
    expect(second).toMatchObject({ ok: false, reason: 'cooldown' });
    expect(g.check(intent({ price: '46900' }), ctx({ now: 1_000_1000 })).ok).toBe(true);
  });

  it('rejects orders above the notional cap and below the venue minimum', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxOrderNotional: '25', orderCooldownMs: 0 });
    expect(g.check(intent({ qty: '0.001' }), ctx()).reason).toBe('notional_cap'); // 0.001*47000 = 47
    expect(g.check(intent({ qty: '0.00001' }), ctx()).reason).toBe('below_min_notional'); // 0.47
  });

  it('rejects fat-finger prices far from mid', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxPriceDeviationBps: 300, orderCooldownMs: 0 });
    expect(g.check(intent({ price: '47000' }), ctx()).ok).toBe(true); // ~208 bps
    expect(g.check(intent({ price: '46000' }), ctx()).reason).toBe('fat_finger'); // ~417 bps
  });

  it('caps inventory in quote currency', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxInventoryQuote: '20', orderCooldownMs: 0 });
    expect(g.check(intent(), ctx({ inventoryQuote: '1.5' })).reason).toBe('inventory_cap'); // 1.5 + 18.8 > 20
    expect(g.check(intent(), ctx({ inventoryQuote: '1' })).ok).toBe(true); // 1 + 18.8 <= 20
  });

  it('checks free balances in both directions', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, orderCooldownMs: 0 });
    expect(g.check(intent(), ctx({ freeQuote: '10' })).reason).toBe('insufficient_balance');
    expect(g.check(intent({ side: 'sell', qty: '0.0004' }), ctx({ freeBase: '0.0002' })).reason).toBe('insufficient_balance');
    expect(g.check(intent({ side: 'sell', qty: '0.0004' }), ctx({ freeBase: '0.0005' })).ok).toBe(true);
  });

  it('refuses new risk while orders are unknown, but allows reduce-only exits', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, orderCooldownMs: 0 });
    expect(g.check(intent(), ctx({ hasUnknownOrders: true })).reason).toBe('unknown_orders');
    expect(g.check(intent({ side: 'sell', reduceOnly: true, price: '48000' }), ctx({ hasUnknownOrders: true })).ok).toBe(true);
  });

  it('trips on consecutive venue rejections and on the daily drawdown kill switch', () => {
    const g = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxConsecutiveRejects: 2, maxDailyDrawdownPct: '10', orderCooldownMs: 0 });
    g.noteVenueReject('bad');
    g.noteVenueReject('bad');
    expect(g.halted?.reason).toContain('consecutive');
    expect(g.check(intent(), ctx()).reason).toBe('halted');
    // Reduce-only still allowed after a halt.
    expect(g.check(intent({ side: 'sell', reduceOnly: true, price: '48000' }), ctx({ hasUnknownOrders: false })).ok).toBe(true);

    const g2 = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxDailyDrawdownPct: '10' });
    expect(g2.checkDrawdown('18.5', '20')).toBe(false);
    expect(g2.checkDrawdown('17.9', '20')).toBe(true);
    expect(g2.halted?.reason).toContain('daily drawdown');
    expect(g2.resume()).toBe(true);
    expect(g2.halted).toBeNull();
  });

  it('equityQuote sums quote plus base holdings valued at mid', () => {
    expect(equityQuote([{ asset: 'USDT', free: '10', locked: '0' }, { asset: 'BTC', free: '0.0001', locked: '0' }], { BTC: '50000' })).toBe('15');
  });
});

describe('OrderBook — randomised invariants', () => {
  it('keeps sides sorted and consistent under random inserts/removes', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let run = 0; run < 20; run++) {
      const book = new OrderBook('X');
      book.applySnapshot([['100', '1']], [['101', '1']], 0);
      const expectedBids = new Map<string, string>([['100', '1']]);
      const expectedAsks = new Map<string, string>([['101', '1']]);
      let seq = 0;
      for (let i = 0; i < 400; i++) {
        seq++;
        const px = String(50 + Math.floor(rnd() * 200) / 2); // canonical key, same as the book's
        const qty = rnd() < 0.3 ? '0' : rnd().toFixed(3);
        const isBid = Number(px) < 100.5;
        (isBid ? expectedBids : expectedAsks).set(px, qty);
        const r = book.applyDiff(seq, seq, isBid ? [[px, qty]] : [], isBid ? [] : [[px, qty]]);
        expect(r).toBe('applied');
      }
      const sides = [
        [expectedBids, book.top(1000).bids, 'desc'],
        [expectedAsks, book.top(1000).asks, 'asc'],
      ] as const;
      for (const [m, side, dir] of sides) {
        const exp = [...m.entries()].filter(([, q]) => Number(q) > 0);
        for (const [p, q] of exp) expect(side.find((l) => l[0] === p)?.[1]).toBe(q);
        expect(side.length).toBe(exp.length);
        for (const l of side) expect(l[1]).toBeDefined();
        const prices = side.map((l) => Number(l[0]));
        const sorted = [...prices].sort((a, b) => (dir === 'desc' ? b - a : a - b));
        expect(prices).toEqual(sorted);
      }
    }
  });
});
