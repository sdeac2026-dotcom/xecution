/**
 * Momentum rotation (time-series / cross-sectional momentum, the most
 * robustly documented crypto factor — Liu & Tsyvinski 2021, "Risks and
 * Returns of Cryptocurrency").
 *
 * Once per `rebalanceHours`: score each asset by `lookbackDays` return
 * divided by annualised volatility. Hold the top scorer with `allocPct` of
 * equity when its score is positive; otherwise hold quote (cash). Trades only
 * when the portfolio drifted more than `driftThresholdPct` from target, so
 * quiet days cost nothing in fees.
 */
import type { Intent } from '../core/types';
import { riskAdjustedMomentum, momentum } from '../core/signals';
import type { Feasibility, Strategy, StrategyContext, StrategyStatus } from './types';
import { num, str, hold, free } from './types';

export interface MomentumState {
  lastRebalance: number;
  holdings: Record<string, string>; // symbol -> quote value at last rebalance
  rebalances: number;
  current: string | null;
}

export class MomentumStrategy implements Strategy<MomentumState> {
  readonly kind = 'momentum';
  readonly title = 'Momentum Rotation';
  readonly description = 'Hold the strongest of a basket by risk-adjusted momentum; step aside to cash when nothing is trending.';
  readonly timeSensitive = true;
  readonly defaultParams = { basket: 'BTCUSDT,ETHUSDT,SOLUSDT', lookbackDays: 30, rebalanceHours: 24, allocPct: 95, driftThresholdPct: 10, minScore: 0, switchMarginPct: 25 };
  readonly schema = [
    { key: 'basket', label: 'Basket (comma-separated symbols)', type: 'symbols' as const },
    { key: 'lookbackDays', label: 'Lookback (days)', type: 'number' as const, step: 1, min: 3, max: 180 },
    { key: 'rebalanceHours', label: 'Rebalance every (hours)', type: 'number' as const, step: 1, min: 1 },
    { key: 'allocPct', label: 'Allocation when invested (%)', type: 'percent' as const, step: 5, min: 10, max: 100 },
    { key: 'driftThresholdPct', label: 'Trade when drift exceeds (%)', type: 'percent' as const, step: 1, min: 1 },
    { key: 'minScore', label: 'Minimum score to invest', type: 'number' as const, step: 0.1 },
    { key: 'switchMarginPct', label: 'Switch only if new leader beats held by (%)', type: 'percent' as const, step: 5, min: 0, help: 'Hysteresis: reduces fee-heavy rotation when two assets are close.' },
  ];
  config;
  state: MomentumState = { lastRebalance: 0, holdings: {}, rebalances: 0, current: null };
  status: StrategyStatus = { phase: 'idle', summary: {} };

  constructor(config: { venue: 'binance' | 'okx'; params: Record<string, unknown> }) {
    this.config = { ...config, params: { ...this.defaultParams, ...config.params } };
  }

  symbols(): string[] {
    return str(this.config, 'basket', 'BTCUSDT,ETHUSDT,SOLUSDT')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
  }
  loadState(s: MomentumState): void {
    this.state = s;
  }
  reset(): void {
    this.state = { lastRebalance: 0, holdings: {}, rebalances: 0, current: null };
  }
  start(): void {
    if (this.status.phase === 'running') return;
    this.status = { phase: 'running', summary: {} };
  }
  halt(reason: string): void {
    this.status = { phase: 'halted', haltedReason: reason, summary: this.status.summary };
  }
  resume(): void {
    this.status = { phase: 'running', summary: this.status.summary };
  }

  /** Rank the basket by risk-adjusted momentum. Returns [] when candles are missing. */
  rank(ctx: StrategyContext): Array<{ symbol: string; score: number; ret: number; vol: number }> {
    const out: Array<{ symbol: string; score: number; ret: number; vol: number }> = [];
    for (const symbol of this.symbols()) {
      const candles = ctx.candles[symbol];
      if (!candles || candles.length < 10) continue;
      const closes = candles.map((c) => c.c);
      const lb = num(this.config, 'lookbackDays', 30);
      out.push({ symbol, score: riskAdjustedMomentum(closes, lb, 365), ret: momentum(closes, lb), vol: 0 });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  onTick(): Intent[] {
    return [];
  }

  onTimer(ctx: StrategyContext): Intent[] {
    if (this.status.phase !== 'running') return [];
    const every = num(this.config, 'rebalanceHours', 24) * 3_600_000;
    const ranked = this.rank(ctx);
    if (ranked.length) {
      this.status.summary = { ...this.status.summary, leader: ranked[0]!.symbol, score: Number(ranked[0]!.score.toFixed(2)) };
    }
    if (ctx.now - this.state.lastRebalance < every) return [];
    this.state.lastRebalance = ctx.now;
    if (!ranked.length) return [];

    const minScore = num(this.config, 'minScore', 0);
    const leader = ranked[0]!;
    const want = leader.score > minScore ? leader.symbol : null;
    // Rotation, not rebalancing: holding the leader is free; only a change of leader trades.
    if (want === this.state.current) {
      // Still sweep up stragglers in other basket assets (e.g. positions adopted after a reload).
      return this.sweepOthers(ctx, want);
    }
    // Hysteresis: keep the current holding unless the new leader is clearly stronger.
    if (this.state.current && want && want !== this.state.current) {
      const held = ranked.find((r) => r.symbol === this.state.current);
      const margin = num(this.config, 'switchMarginPct', 25) / 100;
      if (held && held.score > minScore && leader.score <= held.score * (1 + margin)) return [];
    }
    const target: Record<string, number> = {};
    if (want) target[want] = num(this.config, 'allocPct', 95) / 100;
    const intents = rebalanceTo(ctx, target, num(this.config, 'driftThresholdPct', 10) / 100, this.kind, this.symbols(), ctx.quote);
    if (intents.length) {
      this.state.rebalances++;
      this.state.current = want;
    }
    this.status.summary = { ...this.status.summary, rebalances: this.state.rebalances, holding: this.state.current ?? ctx.quote };
    return intents;
  }

  onFill(): Intent[] {
    return [];
  }

  /** Sell everything held in basket assets other than `keep`. */
  private sweepOthers(ctx: StrategyContext, keep: string | null): Intent[] {
    const intents: Intent[] = [];
    for (const s of this.symbols()) {
      if (s === keep) continue;
      const inst = ctx.instruments[s];
      if (!inst) continue;
      const px = ctx.prices[inst.base] ?? ctx.tickers[s]?.mid ?? '0';
      const qty = Number(free(ctx, inst.base));
      if (qty <= 0) continue;
      if (Number(inst.minNotional) > 0 && qty * Number(px) < Number(inst.minNotional)) continue;
      intents.push({ strategyId: this.kind, venue: ctx.venue, symbol: s, side: 'sell', type: 'market', qty: qty.toString(), reduceOnly: true, reason: `rotate out of ${s}` });
    }
    return intents;
  }

  feasibility(ctx: StrategyContext): Feasibility {
    const issues: Feasibility['issues'] = [];
    let ok = true;
    const missing = this.symbols().filter((s) => !ctx.instruments[s]);
    if (missing.length) {
      ok = false;
      issues.push({ level: 'error', message: `Unknown symbols: ${missing.join(', ')}` });
    }
    const equity = Number(ctx.equityQuote);
    const inst = this.symbols().map((s) => ctx.instruments[s]).find(Boolean);
    const minN = Number(inst?.minNotional ?? 0);
    const alloc = (equity * num(this.config, 'allocPct', 95)) / 100;
    if (minN > 0 && alloc < minN) {
      ok = false;
      issues.push({ level: 'error', message: `Equity ${equity.toFixed(2)} × allocation is below the ${minN} ${ctx.quote} venue minimum.` });
    }
    const lb = num(this.config, 'lookbackDays', 30);
    for (const s of this.symbols()) {
      const c = ctx.candles[s];
      if (c && c.length < lb + 1) issues.push({ level: 'warn', message: `${s}: only ${c.length} daily candles available; lookback is ${lb}.` });
    }
    issues.push({ level: 'info', message: 'Daily candles are fetched from the venue at each rebalance. Turnover is low; fees are paid only when the leader changes.' });
    return { ok, issues };
  }
}

/**
 * Shared rebalancing engine: compute current weights of `symbols` + quote,
 * compare with targets, and emit market orders only when the drift of any
 * leg exceeds `threshold`. Sells are emitted before buys.
 */
export function rebalanceTo(
  ctx: StrategyContext,
  target: Record<string, number>,
  threshold: number,
  strategyId: string,
  symbols: string[],
  quote: string,
): Intent[] {
  const equity = Number(ctx.equityQuote) || 0;
  if (equity <= 0) return [];
  const values: Record<string, number> = {};
  let total = Number(hold(ctx, quote));
  values[quote] = Number(hold(ctx, quote));
  for (const s of symbols) {
    const inst = ctx.instruments[s];
    if (!inst) continue;
    const px = ctx.prices[inst.base] ?? ctx.tickers[s]?.mid ?? '0';
    const v = Number(hold(ctx, inst.base)) * Number(px);
    values[s] = v;
    total += v;
  }
  if (total <= 0) return [];
  const targetKeys = new Set([...symbols, quote]);
  let maxDrift = 0;
  for (const k of targetKeys) {
    const t = k === quote ? 1 - Object.values(target).reduce((a, b) => a + b, 0) : (target[k] ?? 0);
    maxDrift = Math.max(maxDrift, Math.abs((values[k] ?? 0) / total - t));
  }
  if (maxDrift < threshold) return [];

  const intents: Intent[] = [];
  // Sells first: anything above target (plus legacy holdings not in target).
  for (const s of symbols) {
    const inst = ctx.instruments[s];
    if (!inst) continue;
    const t = target[s] ?? 0;
    const excessValue = (values[s] ?? 0) - t * total;
    if (excessValue <= 0) continue;
    const px = ctx.prices[inst.base] ?? ctx.tickers[s]?.mid ?? '0';
    const qty = Math.min(excessValue / Math.max(1e-12, Number(px)), Number(free(ctx, inst.base)));
    if (qty <= 0) continue;
    if (Number(inst.minNotional) > 0 && qty * Number(px) < Number(inst.minNotional)) {
      // Too small to sell on its own: sell the whole position if that clears the minimum.
      const all = Number(free(ctx, inst.base));
      if (t === 0 && all * Number(px) >= Number(inst.minNotional)) intents.push({ strategyId, venue: ctx.venue, symbol: s, side: 'sell', type: 'market', qty: all.toString(), reason: `exit ${s}` });
      continue;
    }
    intents.push({ strategyId, venue: ctx.venue, symbol: s, side: 'sell', type: 'market', qty: qty.toString(), reduceOnly: true, reason: `trim ${s} to ${(t * 100).toFixed(0)}%` });
  }
  // Buys: anything below target, funded by the quote we expect to hold after sells.
  const expectedQuote = (values[quote] ?? 0) + intents.reduce((s, i) => s + Number(i.qty ?? 0) * Number(ctx.prices[ctx.instruments[i.symbol]?.base ?? ''] ?? 0), 0);
  for (const s of symbols) {
    const inst = ctx.instruments[s];
    if (!inst) continue;
    const t = target[s] ?? 0;
    const deficitValue = t * total - (values[s] ?? 0);
    if (deficitValue <= 0) continue;
    const spend = Math.min(deficitValue, expectedQuote);
    if (spend <= 0) continue;
    if (Number(inst.minNotional) > 0 && spend < Number(inst.minNotional)) continue;
    intents.push({ strategyId, venue: ctx.venue, symbol: s, side: 'buy', type: 'market', quoteQty: spend.toFixed(2), reason: `build ${s} to ${(t * 100).toFixed(0)}%` });
  }
  return intents;
}
