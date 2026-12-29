/**
 * Walk-forward parameter validation (paper, Milestone 2: "Do not advance any
 * strategy whose Sharpe/profit factor collapses when simulated latency is
 * doubled").
 *
 * History is split into an in-sample (IS) and an out-of-sample (OOS) window.
 * Every parameter combination is run on both; candidates are ranked by OOS
 * Sharpe with a minimum trade count, and a candidate is only *recommended*
 * when OOS performance does not collapse relative to IS and survives a
 * doubled-slippage stress run.
 */
import type { Candle, Instrument, VenueId } from '../core/types';
import { runBacktest, type BacktestOptions, type BacktestResult, type BacktestStats } from './engine';
import type { StrategyKind } from '../strategies';

export interface WalkForwardInput {
  venue: VenueId;
  strategyKind: StrategyKind;
  grid: Record<string, unknown[]>;
  candles: Record<string, Candle[]>;
  intervalMs: number;
  initialQuote: string;
  instruments: Record<string, Instrument>;
}

export interface WalkForwardCandidate {
  params: Record<string, unknown>;
  is: BacktestStats;
  oos: BacktestStats;
  /** OOS Sharpe under 2× slippage. */
  oosStressed: BacktestStats;
  recommended: boolean;
  reasons: string[];
}

export interface WalkForwardReport {
  venue: VenueId;
  strategyKind: StrategyKind;
  generatedAt: number;
  window: { start: number; split: number; end: number; bars: number };
  minTrades: number;
  minSharpe: number;
  best: WalkForwardCandidate | null;
  all: WalkForwardCandidate[];
}

export function cartesian(grid: Record<string, unknown[]>): Record<string, unknown>[] {
  const keys = Object.keys(grid);
  if (!keys.length) return [{}];
  return keys.reduce<Record<string, unknown>[]>((acc, k) => acc.flatMap((a) => grid[k]!.map((v) => ({ ...a, [k]: v }))), [{}]);
}

export function splitCandles(candles: Record<string, Candle[]>, trainFrac: number): { is: Record<string, Candle[]>; oos: Record<string, Candle[]>; splitIndex: number } {
  const len = Math.min(...Object.values(candles).map((c) => c.length));
  const cut = Math.floor(len * trainFrac);
  const is: Record<string, Candle[]> = {};
  const oos: Record<string, Candle[]> = {};
  for (const [s, c] of Object.entries(candles)) {
    is[s] = c.slice(0, cut);
    // Warm-up for lookbacks: the OOS run starts slightly before the split so indicators are primed.
    oos[s] = c.slice(Math.max(0, cut - 60));
  }
  return { is, oos, splitIndex: cut };
}

export function walkForward(input: WalkForwardInput, opts: { trainFrac?: number; minTrades?: number; minSharpe?: number; slippageBps?: number } = {}): WalkForwardReport {
  const trainFrac = opts.trainFrac ?? 0.6;
  const minTrades = opts.minTrades ?? 4;
  const minSharpe = opts.minSharpe ?? 0.5;
  const slip = opts.slippageBps ?? 5;
  const { is, oos, splitIndex } = splitCandles(input.candles, trainFrac);
  const base = (candles: Record<string, Candle[]>, slippageBps: number, params: Record<string, unknown>): BacktestOptions => ({
    venue: input.venue,
    strategyKind: input.strategyKind,
    params,
    candles,
    intervalMs: input.intervalMs,
    initialQuote: input.initialQuote,
    instruments: input.instruments,
    slippageBps,
  });
  const all: WalkForwardCandidate[] = [];
  for (const params of cartesian(input.grid)) {
    const isR = safeRun(base(is, slip, params));
    const oosR = safeRun(base(oos, slip, params));
    const oosS = safeRun(base(oos, slip * 2, params));
    if (!isR || !oosR || !oosS) continue;
    const reasons: string[] = [];
    if (oosR.stats.trades < minTrades) reasons.push(`only ${oosR.stats.trades} out-of-sample trades (< ${minTrades})`);
    if (oosR.stats.sharpe < minSharpe) reasons.push(`out-of-sample Sharpe ${oosR.stats.sharpe.toFixed(2)} < ${minSharpe}`);
    if (oosR.stats.totalReturn <= 0) reasons.push(`out-of-sample return ${oosR.stats.totalReturn.toFixed(4)} is not positive`);
    if (isR.stats.sharpe > 0 && oosR.stats.sharpe < isR.stats.sharpe * 0.4) reasons.push('out-of-sample Sharpe collapses versus in-sample');
    if (oosS.stats.totalReturn <= 0 && oosR.stats.totalReturn > 0) reasons.push('return turns negative under doubled slippage');
    if (oosR.stats.feesPaidQuote > oosR.stats.totalReturn * Number(input.initialQuote)) reasons.push('fees exceed gross profit');
    all.push({ params, is: isR.stats, oos: oosR.stats, oosStressed: oosS.stats, recommended: reasons.length === 0, reasons });
  }
  all.sort((a, b) => Number(b.recommended) - Number(a.recommended) || b.oos.sharpe - a.oos.sharpe || b.oos.totalReturn - a.oos.totalReturn);
  const best = all.find((c) => c.recommended) ?? null;
  const len = Math.min(...Object.values(input.candles).map((c) => c.length));
  return {
    venue: input.venue,
    strategyKind: input.strategyKind,
    generatedAt: Date.now(),
    window: { start: input.candles[Object.keys(input.candles)[0]!]![0]!.t, split: input.candles[Object.keys(input.candles)[0]!]![splitIndex]!.t, end: input.candles[Object.keys(input.candles)[0]!]![len - 1]!.t, bars: len },
    minTrades,
    minSharpe,
    best,
    all,
  };
}

function safeRun(o: BacktestOptions): BacktestResult | null {
  try {
    if (Math.min(...Object.values(o.candles).map((c) => c.length)) < 30) return null;
    return runBacktest(o);
  } catch (err) {
    console.warn('[walkforward] run failed', err);
    return null;
  }
}

/** Compact serialisable form for `public/calibration/*.json`. */
export function calibrationJson(r: WalkForwardReport, candles: Record<string, Candle[]>, initialQuote: string, takerFee: string) {
  const first = Object.values(candles)[0] ?? [];
  const bh = first.length ? first[first.length - 1]!.c / first[Math.floor(first.length * 0.6)]!.c - 1 : 0;
  return {
    venue: r.venue,
    strategy: r.strategyKind,
    generatedAt: new Date(r.generatedAt).toISOString(),
    window: { from: new Date(r.window.start).toISOString(), split: new Date(r.window.split).toISOString(), to: new Date(r.window.end).toISOString(), bars: r.window.bars },
    criteria: { minTrades: r.minTrades, minSharpe: r.minSharpe, trainFraction: 0.6 },
    verdict: r.best ? 'recommended' : 'no-candidate-passed',
    recommendedParams: r.best?.params ?? null,
    outOfSample: r.best
      ? { totalReturn: r.best.oos.totalReturn, sharpe: r.best.oos.sharpe, maxDrawdown: r.best.oos.maxDrawdown, trades: r.best.oos.trades, feesPaid: r.best.oos.feesPaidQuote, stressedReturn: r.best.oosStressed.totalReturn }
      : null,
    benchmark: { buyAndHoldOosReturn: bh },
    initialQuote,
    takerFee,
    candidates: r.all.slice(0, 8).map((c) => ({ params: c.params, recommended: c.recommended, reasons: c.reasons, oos: { totalReturn: c.oos.totalReturn, sharpe: c.oos.sharpe, maxDrawdown: c.oos.maxDrawdown, trades: c.oos.trades }, is: { totalReturn: c.is.totalReturn, sharpe: c.is.sharpe } })),
  };
}
