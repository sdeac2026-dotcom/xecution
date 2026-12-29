/**
 * Threshold rebalancing of a fixed-weight basket.
 *
 * Targets are constant (e.g. 50 % BTC / 50 % ETH). On each timer tick the
 * current weights are compared with the targets; when any leg has drifted
 * more than `thresholdPct`, market orders bring the basket back. This
 * systematically sells winners and buys losers, and only pays fees when the
 * portfolio has actually moved.
 */
import type { Intent } from '../core/types';
import type { Feasibility, Strategy, StrategyContext, StrategyStatus } from './types';
import { num, str } from './types';
import { rebalanceTo } from './momentum';

export interface RebalanceState {
  lastCheck: number;
  rebalances: number;
}

export class RebalanceStrategy implements Strategy<RebalanceState> {
  readonly kind = 'rebalance';
  readonly title = 'Threshold Rebalance';
  readonly description = 'Keep a fixed-weight basket; trade back to target only when weights drift too far.';
  readonly timeSensitive = true;
  readonly defaultParams = { weights: 'BTCUSDT:50,ETHUSDT:50', thresholdPct: 10, checkHours: 6 };
  readonly schema = [
    { key: 'weights', label: 'Weights (SYMBOL:pct, …)', type: 'symbols' as const, help: 'Percentages must sum to ≤ 100. The remainder stays in quote.' },
    { key: 'thresholdPct', label: 'Drift threshold (%)', type: 'percent' as const, step: 1, min: 1 },
    { key: 'checkHours', label: 'Check every (hours)', type: 'number' as const, step: 1, min: 1 },
  ];
  config;
  state: RebalanceState = { lastCheck: 0, rebalances: 0 };
  status: StrategyStatus = { phase: 'idle', summary: {} };

  constructor(config: { venue: 'binance' | 'okx'; params: Record<string, unknown> }) {
    this.config = { ...config, params: { ...this.defaultParams, ...config.params } };
  }

  /** Parse "BTCUSDT:50,ETHUSDT:50" into targets. */
  targets(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const part of str(this.config, 'weights', 'BTCUSDT:50,ETHUSDT:50').split(',')) {
      const [s, p] = part.split(':').map((x) => x?.trim());
      if (s && p && Number(p) > 0) out[s.toUpperCase()] = Number(p) / 100;
    }
    return out;
  }

  symbols(): string[] {
    return Object.keys(this.targets());
  }
  loadState(s: RebalanceState): void {
    this.state = s;
  }
  reset(): void {
    this.state = { lastCheck: 0, rebalances: 0 };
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

  onTick(): Intent[] {
    return [];
  }

  onTimer(ctx: StrategyContext): Intent[] {
    if (this.status.phase !== 'running') return [];
    const every = num(this.config, 'checkHours', 6) * 3_600_000;
    if (ctx.now - this.state.lastCheck < every) return [];
    this.state.lastCheck = ctx.now;
    const intents = rebalanceTo(ctx, this.targets(), num(this.config, 'thresholdPct', 10) / 100, this.kind, this.symbols(), ctx.quote);
    if (intents.length) this.state.rebalances++;
    this.status.summary = { rebalances: this.state.rebalances, legs: this.symbols().length };
    return intents;
  }

  onFill(): Intent[] {
    return [];
  }

  feasibility(ctx: StrategyContext): Feasibility {
    const issues: Feasibility['issues'] = [];
    let ok = true;
    const t = this.targets();
    const sum = Object.values(t).reduce((a, b) => a + b, 0);
    if (sum > 1.0001) {
      ok = false;
      issues.push({ level: 'error', message: `Weights sum to ${(sum * 100).toFixed(0)} %; they must not exceed 100 %.` });
    }
    if (!Object.keys(t).length) {
      ok = false;
      issues.push({ level: 'error', message: 'No valid weights. Use SYMBOL:percent pairs.' });
    }
    const equity = Number(ctx.equityQuote);
    for (const [s, w] of Object.entries(t)) {
      const inst = ctx.instruments[s];
      if (!inst) {
        ok = false;
        issues.push({ level: 'error', message: `Unknown symbol ${s}` });
        continue;
      }
      const leg = equity * w;
      if (Number(inst.minNotional) > 0 && leg < Number(inst.minNotional)) {
        ok = false;
        issues.push({ level: 'error', message: `${s}: ${(w * 100).toFixed(0)} % of ${equity.toFixed(2)} = ${leg.toFixed(2)} ${ctx.quote} is below the ${inst.minNotional} minimum.` });
      }
    }
    return { ok, issues };
  }
}
