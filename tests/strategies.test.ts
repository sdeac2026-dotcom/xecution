import { describe, it, expect } from 'vitest';
import { GridStrategy } from '../src/strategies/grid';
import { DcaStrategy } from '../src/strategies/dca';
import { MomentumStrategy, rebalanceTo } from '../src/strategies/momentum';
import { RebalanceStrategy } from '../src/strategies/rebalance';
import { createStrategy, STRATEGY_KINDS, strategyMeta } from '../src/strategies';
import type { StrategyContext } from '../src/strategies/types';
import type { Balance, Candle, Instrument, Order, Ticker } from '../src/core/types';

const BINANCE_BTC: Instrument = { venue: 'binance', symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01000000', stepSize: '0.00001000', minQty: '0.00001000', minNotional: '5.00000000', makerFee: '0.001', takerFee: '0.001' };
const OKX_BTC: Instrument = { ...BINANCE_BTC, venue: 'okx', symbol: 'BTC-USDT', tickSize: '0.1', stepSize: '0.00000001', minQty: '0.00001', minNotional: '0', makerFee: '0.0008', takerFee: '0.001' };
const OKX_ETH: Instrument = { ...OKX_BTC, symbol: 'ETH-USDT', base: 'ETH' };
const BINANCE_ETH: Instrument = { ...BINANCE_BTC, symbol: 'ETHUSDT', base: 'ETH' };

function ctx(over: Partial<StrategyContext> = {}): StrategyContext {
  const ticker: Ticker = { symbol: 'BTC-USDT', bid: '2499', bidQty: '1', ask: '2501', askQty: '1', mid: '2500', ts: 1 };
  return {
    now: 1_700_000_000_000,
    venue: 'okx',
    instruments: { 'BTC-USDT': OKX_BTC, 'ETH-USDT': OKX_ETH, BTCUSDT: BINANCE_BTC, ETHUSDT: BINANCE_ETH },
    tickers: { 'BTC-USDT': ticker, BTCUSDT: { ...ticker, symbol: 'BTCUSDT' }, 'ETH-USDT': { ...ticker, symbol: 'ETH-USDT', mid: '1600', bid: '1599', ask: '1601' } },
    books: {},
    candles: {},
    balances: [{ asset: 'USDT', free: '20', locked: '0' }],
    resting: [],
    prices: { BTC: '2500', ETH: '1600' },
    quote: 'USDT',
    equityQuote: '20',
    ...over,
  };
}

describe('GridStrategy', () => {
  it('generates geometric levels spanning ±range around the mid', () => {
    const g = new GridStrategy({ venue: 'okx', params: { symbol: 'BTC-USDT', rangePct: 20, levels: 5, capitalQuote: '20' } });
    const levels = g.computeLevels('100');
    expect(levels.length).toBe(5);
    expect(Number(levels[0])).toBeCloseTo(80, 5);
    expect(Number(levels[4])).toBeCloseTo(120, 5);
    const ratios = levels.slice(1).map((p, i) => Number(p) / Number(levels[i]!));
    ratios.forEach((r) => expect(r).toBeCloseTo(ratios[0]!, 6));
  });

  it('rests post-only buys below the mid only, sized to capital/levels, and is idempotent', () => {
    const g = new GridStrategy({ venue: 'okx', params: { symbol: 'BTC-USDT', rangePct: 10, levels: 4, capitalQuote: '20' } });
    g.start();
    const c = ctx();
    const intents = g.onTick(c);
    expect(intents.length).toBeGreaterThan(0);
    for (const i of intents) {
      expect(i.side).toBe('buy');
      expect(i.type).toBe('post_only');
      expect(Number(i.price!)).toBeLessThan(2500);
      expect(Number(i.qty!) * Number(i.price!)).toBeCloseTo(5, 2);
      expect(i.price).toMatch(/^\d+\.\d$/); // OKX tick 0.1
    }
    // Same tick again with those orders resting → nothing new.
    const resting: Order[] = intents.map((i, k) => ({ ...i, clientOrderId: `c${k}`, status: 'open', filledQty: '0', filledQuote: '0', avgPrice: '0', fees: [], createdAt: 1, updatedAt: 1, attempts: 1 }));
    expect(g.onTick(ctx({ resting }))).toEqual([]);
  });

  it('bumps a level to the venue minimum and never emits a below-minimum order', () => {
    const g = new GridStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', rangePct: 10, levels: 8, capitalQuote: '20' } });
    g.start();
    const intents = g.onTick(ctx({ venue: 'binance' }));
    for (const i of intents) expect(Number(i.qty!) * Number(i.price!)).toBeGreaterThanOrEqual(5);
  });

  it('after a buy fill places the sell one level up, and after that sell fills re-arms the buy', () => {
    const g = new GridStrategy({ venue: 'okx', params: { symbol: 'BTC-USDT', rangePct: 10, levels: 4, capitalQuote: '20' } });
    g.start();
    const c = ctx();
    const buys = g.onTick(c);
    const lowest = buys.reduce((a, b) => (Number(a.price) < Number(b.price) ? a : b));
    // The buy at the lowest level filled.
    const buyFill = { id: 'f1', venue: 'okx' as const, symbol: 'BTC-USDT', side: 'buy' as const, price: lowest.price!, qty: lowest.qty!, quoteQty: (Number(lowest.qty) * Number(lowest.price)).toString(), fee: '0', feeAsset: 'BTC', time: 1, source: 'push' as const };
    const balances: Balance[] = [{ asset: 'USDT', free: '15', locked: '0' }, { asset: 'BTC', free: lowest.qty!, locked: '0' }];
    const order = { ...lowest, clientOrderId: 'x', status: 'filled' } as Order;
    const sells = g.onFill(ctx({ balances }), buyFill, order);
    expect(sells.length).toBe(1);
    expect(sells[0]!.side).toBe('sell');
    expect(Number(sells[0]!.price)).toBeGreaterThan(Number(lowest.price!));
    expect(sells[0]!.qty).toBe(lowest.qty);
    expect(g.state.cycles).toBe(0);
    // The sell fills → cycle complete, buy re-armed.
    const sellFill = { ...buyFill, id: 'f2', side: 'sell' as const, price: sells[0]!.price!, qty: sells[0]!.qty!, quoteQty: (Number(sells[0]!.qty) * Number(sells[0]!.price)).toString() };
    const rebuy = g.onFill(ctx({ balances: [{ asset: 'USDT', free: '20', locked: '0' }] }), sellFill, { ...sells[0]!, clientOrderId: 'y', status: 'filled' } as Order);
    expect(rebuy.length).toBe(1);
    expect(rebuy[0]!.side).toBe('buy');
    expect(rebuy[0]!.price).toBe(lowest.price);
    expect(g.state.cycles).toBe(1);
    expect(Number(g.state.grossProfitQuote)).toBeGreaterThan(0);
  });

  it('reports feasibility against venue minimums and suggests fewer levels', () => {
    const g = new GridStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', rangePct: 12, levels: 10, capitalQuote: '20' } });
    const f = g.feasibility(ctx({ venue: 'binance' }));
    expect(f.ok).toBe(true);
    expect(f.issues.some((i) => i.level === 'warn')).toBe(true);
    expect(f.suggested).toEqual({ levels: 3 });
    const g2 = new GridStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', levels: 4, capitalQuote: '8' } });
    expect(g2.feasibility(ctx({ venue: 'binance' })).ok).toBe(false);
    const okx = new GridStrategy({ venue: 'okx', params: { symbol: 'BTC-USDT', levels: 20, capitalQuote: '20' } });
    expect(okx.feasibility(ctx()).ok).toBe(true);
  });
});

describe('DcaStrategy', () => {
  it('buys on schedule and takes profit only after fees', () => {
    const d = new DcaStrategy({ venue: 'okx', params: { symbol: 'BTC-USDT', quoteQty: '5', everyHours: 24, takeProfitPct: 3 } });
    d.start();
    const c = ctx();
    expect(d.onTimer(c).length).toBe(1);
    expect(d.onTimer(c).length).toBe(0); // not yet
    const nextDay = ctx({ now: c.now + 24 * 3600_000 + 1 });
    expect(d.onTimer(nextDay).length).toBe(1);
    // Fill the first buy at 2500 with a 0.1 % fee in quote.
    const fill = { id: 'f', venue: 'okx' as const, symbol: 'BTC-USDT', side: 'buy' as const, price: '2500', qty: '0.002', quoteQty: '5', fee: '0.005', feeAsset: 'USDT', time: c.now, source: 'push' as const };
    expect(d.onFill(c, fill, {} as Order)).toEqual([]); // not in profit yet
    expect(d.state.lots[0]!.costPrice).toBeCloseTo(2502.5, 1);
    // Price +3 % → sell.
    const up = ctx({ now: c.now + 1000, tickers: { 'BTC-USDT': { ...c.tickers['BTC-USDT']!, mid: '2580', bid: '2579', ask: '2581' } }, prices: { BTC: '2580' }, balances: [{ asset: 'USDT', free: '15', locked: '0' }, { asset: 'BTC', free: '0.002', locked: '0' }] });
    const sells = d.onTick(up);
    expect(sells.length).toBe(1);
    expect(sells[0]!.side).toBe('sell');
    expect(sells[0]!.type).toBe('market');
    expect(d.state.lots.length).toBe(0);
    expect(d.state.sells).toBe(1);
    expect(Number(d.state.realizedPnlQuote)).toBeGreaterThan(0);
  });

  it('merges small lots on Binance until a sell clears the $5 minimum', () => {
    const d = new DcaStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', quoteQty: '5', takeProfitPct: 3 } });
    d.start();
    const c = ctx({ venue: 'binance', balances: [{ asset: 'USDT', free: '50', locked: '0' }] });
    d.onFill(c, { id: '1', venue: 'binance', symbol: 'BTCUSDT', side: 'buy', price: '2500', qty: '0.001', quoteQty: '2.5', fee: '0', feeAsset: '', time: 1, source: 'poll' }, {} as Order);
    const up = ctx({ venue: 'binance', tickers: { ...c.tickers, BTCUSDT: { ...c.tickers.BTCUSDT!, mid: '2600', bid: '2599', ask: '2601' } }, prices: { BTC: '2600' }, balances: [{ asset: 'USDT', free: '50', locked: '0' }, { asset: 'BTC', free: '0.001', locked: '0' }] });
    // $2.6 < $5 minimum → cannot sell yet.
    expect(d.onTick(up)).toEqual([]);
    d.onFill(c, { id: '2', venue: 'binance', symbol: 'BTCUSDT', side: 'buy', price: '2500', qty: '0.001', quoteQty: '2.5', fee: '0', feeAsset: '', time: 2, source: 'poll' }, {} as Order);
    const up2 = ctx({ ...up, balances: [{ asset: 'USDT', free: '50', locked: '0' }, { asset: 'BTC', free: '0.002', locked: '0' }] });
    const sells = d.onTick(up2);
    expect(sells.length).toBe(1);
    expect(Number(sells[0]!.qty!) * 2600).toBeGreaterThanOrEqual(5);
  });

  it('refuses a take-profit that cannot cover fees', () => {
    const d = new DcaStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', quoteQty: '5', takeProfitPct: 0.15 } });
    const f = d.feasibility(ctx({ venue: 'binance' }));
    expect(f.ok).toBe(false);
    expect(f.issues.some((i) => i.message.includes('fees'))).toBe(true);
    const small = new DcaStrategy({ venue: 'binance', params: { symbol: 'BTCUSDT', quoteQty: '3' } });
    expect(small.feasibility(ctx({ venue: 'binance' })).ok).toBe(false);
  });
});

function trend(start: number, daily: number, n = 60): Candle[] {
  const out: Candle[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = p * (1 + daily);
    out.push({ t: i * 86_400_000, o, h: Math.max(o, p), l: Math.min(o, p), c: p, v: 1 });
  }
  return out;
}

describe('MomentumStrategy', () => {
  it('ranks by risk-adjusted momentum and rotates into the leader', () => {
    const m = new MomentumStrategy({ venue: 'okx', params: { basket: 'BTC-USDT,ETH-USDT', lookbackDays: 20, rebalanceHours: 24, allocPct: 95 } });
    m.start();
    const candles = { 'BTC-USDT': trend(2000, 0.005), 'ETH-USDT': trend(2000, -0.003) };
    const c = ctx({ candles });
    const ranked = m.rank(c);
    expect(ranked[0]!.symbol).toBe('BTC-USDT');
    expect(ranked[0]!.score).toBeGreaterThan(0);
    const intents = m.onTimer(c);
    expect(intents).toEqual([expect.objectContaining({ symbol: 'BTC-USDT', side: 'buy', type: 'market' })]);
    expect(Number(intents[0]!.quoteQty)).toBeCloseTo(19, 1);
    expect(m.state.current).toBe('BTC-USDT');
  });

  it('steps aside to cash when nothing has positive momentum', () => {
    const m = new MomentumStrategy({ venue: 'okx', params: { basket: 'BTC-USDT,ETH-USDT', lookbackDays: 20, allocPct: 95 } });
    m.start();
    const candles = { 'BTC-USDT': trend(2000, -0.004), 'ETH-USDT': trend(2000, -0.002) };
    const c = ctx({ candles, balances: [{ asset: 'USDT', free: '2', locked: '0' }, { asset: 'ETH', free: '0.005', locked: '0' }], equityQuote: '10' });
    const intents = m.onTimer(c);
    expect(intents).toEqual([expect.objectContaining({ symbol: 'ETH-USDT', side: 'sell' })]);
    expect(m.state.current).toBeNull();
  });

  it('does not trade inside the drift threshold', () => {
    const m = new MomentumStrategy({ venue: 'okx', params: { basket: 'BTC-USDT', lookbackDays: 20, allocPct: 95, driftThresholdPct: 10 } });
    m.start();
    const candles = { 'BTC-USDT': trend(2000, 0.005) };
    const holding = ctx({ candles, balances: [{ asset: 'USDT', free: '1.5', locked: '0' }, { asset: 'BTC', free: '0.0074', locked: '0' }], equityQuote: '20', prices: { BTC: '2500' } });
    expect(m.onTimer(holding)).toEqual([]);
  });
});

describe('rebalanceTo', () => {
  it('emits sells before buys and respects the drift threshold', () => {
    const target = { 'BTC-USDT': 0.5, 'ETH-USDT': 0.5 };
    const drifted = ctx({ balances: [{ asset: 'USDT', free: '0', locked: '0' }, { asset: 'BTC', free: '0.006', locked: '0' }, { asset: 'ETH', free: '0.003125', locked: '0' }], prices: { BTC: '2500', ETH: '1600' }, equityQuote: '20' });
    const intents = rebalanceTo(drifted, target, 0.1, 'rebalance', ['BTC-USDT', 'ETH-USDT'], 'USDT');
    expect(intents.map((i) => `${i.side} ${i.symbol}`)).toEqual(['sell BTC-USDT', 'buy ETH-USDT']);
    const calm = ctx({ balances: [{ asset: 'USDT', free: '0', locked: '0' }, { asset: 'BTC', free: '0.00396', locked: '0' }, { asset: 'ETH', free: '0.0061875', locked: '0' }], prices: { BTC: '2500', ETH: '1600' }, equityQuote: '20' });
    expect(rebalanceTo(calm, target, 0.1, 'rebalance', ['BTC-USDT', 'ETH-USDT'], 'USDT')).toEqual([]);
  });
});

describe('RebalanceStrategy', () => {
  it('validates weights and venue minimums', () => {
    const r = new RebalanceStrategy({ venue: 'binance', params: { weights: 'BTCUSDT:50,ETHUSDT:50' } });
    expect(r.targets()).toEqual({ BTCUSDT: 0.5, ETHUSDT: 0.5 });
    expect(r.feasibility(ctx({ venue: 'binance' })).ok).toBe(true); // $10 per leg ≥ $5
    const tooMany = new RebalanceStrategy({ venue: 'binance', params: { weights: 'BTCUSDT:60,ETHUSDT:60' } });
    expect(tooMany.feasibility(ctx({ venue: 'binance' })).ok).toBe(false);
    const tooSmall = new RebalanceStrategy({ venue: 'binance', params: { weights: 'BTCUSDT:20,ETHUSDT:20,ETHUSDT:10' } });
    expect(tooSmall.feasibility(ctx({ venue: 'binance', equityQuote: '20' })).ok).toBe(false);
  });
});

describe('registry', () => {
  it('instantiates every strategy with defaults and metadata', () => {
    for (const k of STRATEGY_KINDS) {
      const s = createStrategy(k, 'okx');
      expect(s.kind).toBe(k);
      const meta = strategyMeta(k);
      expect(meta.title.length).toBeGreaterThan(2);
      expect(meta.schema.length).toBeGreaterThan(0);
    }
    const g = createStrategy('grid', 'okx', { levels: 3 }, { levels: [], startedAt: 1, cycles: 2, grossProfitQuote: '0.1' });
    expect((g.state as { cycles: number }).cycles).toBe(2);
  });
});
