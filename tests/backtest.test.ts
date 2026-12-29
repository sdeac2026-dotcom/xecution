import { describe, it, expect } from 'vitest';
import { runBacktest, buyAndHold } from '../src/backtest/engine';
import { walkForward, cartesian, splitCandles } from '../src/backtest/walkforward';
import type { Candle, Instrument } from '../src/core/types';

const INST: Instrument = { venue: 'okx', symbol: 'BTC-USDT', base: 'BTC', quote: 'USDT', tickSize: '0.1', stepSize: '0.00000001', minQty: '0.00001', minNotional: '0', makerFee: '0.0008', takerFee: '0.001' };

/** Deterministic synthetic path: sine wave between 90 and 110. */
function wave(n = 300): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + 10 * Math.sin(i / 9);
    const o = 100 + 10 * Math.sin((i - 1) / 9);
    out.push({ t: i * 86_400_000, o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5, c, v: 1 });
  }
  return out;
}
function ramp(n = 300, daily = 0.01): Candle[] {
  let p = 100;
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const o = p;
    p *= 1 + daily;
    out.push({ t: i * 86_400_000, o, h: Math.max(o, p), l: Math.min(o, p), c: p, v: 1 });
  }
  return out;
}

describe('backtester', () => {
  it('is deterministic for identical inputs', () => {
    const o = { venue: 'okx' as const, strategyKind: 'grid' as const, params: { symbol: 'BTC-USDT', rangePct: 12, levels: 6, capitalQuote: '20' }, candles: { 'BTC-USDT': wave() }, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST } };
    expect(JSON.stringify(runBacktest(o))).toBe(JSON.stringify(runBacktest(o)));
  });

  it('grid completes cycles in an oscillating market and pays maker fees', () => {
    const r = runBacktest({ venue: 'okx', strategyKind: 'grid', params: { symbol: 'BTC-USDT', rangePct: 12, levels: 6, capitalQuote: '20' }, candles: { 'BTC-USDT': wave() }, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST } });
    expect(r.stats.cycles).toBeGreaterThan(3);
    expect(r.stats.feesPaidQuote).toBeGreaterThan(0);
    expect(r.riskRejects).toBe(0);
    expect(r.stats.totalReturn).toBeGreaterThan(0);
    // Every fill carries the maker fee (0.08 %) on its notional.
    for (const f of r.fills) expect(f.fee).toBeCloseTo(f.quoteQty * 0.0008, 8);
  });

  it('loses (like the market) when price leaves the grid downward — no free lunch', () => {
    const r = runBacktest({ venue: 'okx', strategyKind: 'grid', params: { symbol: 'BTC-USDT', rangePct: 10, levels: 6, capitalQuote: '20' }, candles: { 'BTC-USDT': ramp(300, -0.01) }, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST } });
    expect(r.stats.totalReturn).toBeLessThan(0);
    // But less than buy-and-hold, since part of the capital stayed in quote.
    const bh = buyAndHold(ramp(300, -0.01), '20', '0.001');
    expect(r.stats.totalReturn).toBeGreaterThan(bh[bh.length - 1]!.equity / 20 - 1);
  });

  it('momentum rides an uptrend and pays taker fees only on switches', () => {
    const eth: Instrument = { ...INST, symbol: 'ETH-USDT', base: 'ETH' };
    const candles = { 'BTC-USDT': ramp(200, 0.01), 'ETH-USDT': ramp(200, -0.005) };
    const r = runBacktest({ venue: 'okx', strategyKind: 'momentum', params: { basket: 'BTC-USDT,ETH-USDT', lookbackDays: 20, allocPct: 95 }, candles, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST, 'ETH-USDT': eth } });
    expect(r.fills.length).toBeLessThan(6); // one entry, held
    expect(r.fills[0]).toMatchObject({ symbol: 'BTC-USDT', side: 'buy' });
    expect(r.stats.totalReturn).toBeGreaterThan(0.3);
    expect(r.fills[0]!.fee).toBeCloseTo(r.fills[0]!.quoteQty * 0.001, 8);
  });

  it('enforces venue minimum order size through the risk gate', () => {
    const binance: Instrument = { ...INST, venue: 'binance', symbol: 'BTCUSDT', minNotional: '5', tickSize: '0.01', stepSize: '0.00001', makerFee: '0.001', takerFee: '0.001' };
    const r = runBacktest({ venue: 'binance', strategyKind: 'grid', params: { symbol: 'BTCUSDT', rangePct: 12, levels: 6, capitalQuote: '20' }, candles: { BTCUSDT: wave() }, intervalMs: 86_400_000, initialQuote: '20', instruments: { BTCUSDT: binance } });
    for (const f of r.fills) expect(f.quoteQty).toBeGreaterThanOrEqual(5);
  });
});

describe('walk-forward', () => {
  it('splits history and ranks candidates by out-of-sample Sharpe', () => {
    const candles = { 'BTC-USDT': wave(400) };
    const { is, oos, splitIndex } = splitCandles(candles, 0.6);
    expect(splitIndex).toBe(240);
    expect(is['BTC-USDT']!.length).toBe(240);
    expect(oos['BTC-USDT']!.length).toBe(220); // 60-bar warm-up
    const report = walkForward({ venue: 'okx', strategyKind: 'grid', grid: { symbol: ['BTC-USDT'], rangePct: [8, 12], levels: [4, 6] }, candles, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST } });
    expect(report.all.length).toBe(4);
    expect(cartesian({ a: [1, 2], b: [3] })).toEqual([{ a: 1, b: 3 }, { a: 2, b: 3 }]);
    for (const c of report.all) expect(c.oos.trades).toBeGreaterThan(0);
    const sorted = [...report.all].sort((a, b) => b.oos.sharpe - a.oos.sharpe);
    expect(report.all[0]!.oos.sharpe).toBe(sorted[0]!.oos.sharpe);
  });

  it('refuses candidates with too few out-of-sample trades', () => {
    const candles = { 'BTC-USDT': ramp(120, 0.02) };
    const report = walkForward({ venue: 'okx', strategyKind: 'grid', grid: { symbol: ['BTC-USDT'], rangePct: [5], levels: [3] }, candles, intervalMs: 86_400_000, initialQuote: '20', instruments: { 'BTC-USDT': INST } }, { minTrades: 50 });
    expect(report.best).toBeNull();
    expect(report.all[0]!.reasons.join(' ')).toMatch(/trades/);
  });
});
