/**
 * Signal & statistics library (pure functions over JS numbers).
 *
 * These run in the research/decision layer (moments, volatility, backtest
 * statistics). They never produce values that are written to the wire without
 * first passing through the decimal layer.
 */

/** Simple return over `lookback` periods: last / first − 1. */
export function momentum(closes: number[], lookback: number): number {
  if (lookback <= 0 || closes.length < lookback + 1) return 0;
  const first = closes[closes.length - 1 - lookback]!;
  return first === 0 ? 0 : closes[closes.length - 1]! / first - 1;
}

/** Annualised volatility of log returns over the last `window` periods. */
export function realizedVol(closes: number[], window: number, periodsPerYear: number): number {
  if (closes.length < window + 1 || window < 2) return 0;
  const n = closes.length;
  const rets: number[] = [];
  for (let i = n - window; i < n; i++) {
    const a = closes[i - 1]!;
    const c = closes[i]!;
    if (a > 0 && c > 0) rets.push(Math.log(c / a));
  }
  if (rets.length < 2) return 0;
  return stdev(rets) * Math.sqrt(periodsPerYear);
}

/** Return divided by annualised volatility (used for cross-asset ranking). */
export function riskAdjustedMomentum(closes: number[], lookback: number, periodsPerYear: number): number {
  const vol = realizedVol(closes, lookback, periodsPerYear);
  const r = momentum(closes, lookback);
  if (vol <= 0) return r > 0 ? Number.POSITIVE_INFINITY : r < 0 ? Number.NEGATIVE_INFINITY : 0;
  return r / vol;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

/** Annualised Sharpe ratio of a series of period returns. */
export function sharpe(returns: number[], periodsPerYear: number, riskFreeAnnual = 0): number {
  if (returns.length < 2) return 0;
  const ex = returns.map((r) => r - riskFreeAnnual / periodsPerYear);
  const sd = stdev(ex);
  if (sd === 0) return 0;
  return (mean(ex) / sd) * Math.sqrt(periodsPerYear);
}

/** Maximum peak-to-trough drawdown as a positive fraction (0.25 = −25 %). */
export function maxDrawdown(equity: number[]): number {
  let peak = -Infinity;
  let mdd = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    if (peak > 0) mdd = Math.max(mdd, peak > 0 ? 1 - e / peak : 0);
  }
  return mdd;
}

/** Percentage quantile of a sorted-or-unsorted array (0..1). Linear interpolation. */
export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? s[lo]! : s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Rolling z-score of the last value against the previous `window` values. */
export function rollingZ(xs: number[], window: number): number {
  if (xs.length < window + 1) return 0;
  const hist = xs.slice(-window - 1, -1);
  const sd = stdev(hist);
  if (sd === 0) return 0;
  return (xs[xs.length - 1]! - mean(hist)) / sd;
}

/** Exponentially weighted moving average of a series. */
export function ewma(xs: number[], halflife: number): number[] {
  const out: number[] = [];
  if (xs.length === 0) return out;
  const alpha = 1 - Math.pow(0.5, 1 / halflife);
  let prev = xs[0]!;
  out.push(prev);
  for (let i = 1; i < xs.length; i++) {
    prev = alpha * xs[i]! + (1 - alpha) * prev;
    out.push(prev);
  }
  return out;
}
