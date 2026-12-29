/**
 * Strategy contract. Strategies are pure decision functions: they receive a
 * context snapshot and return intents. They never touch the venue, never see
 * credentials, and must be deterministic in `(config, state, ctx)` so the
 * same code can be replayed in the backtester.
 */
import type { Balance, Candle, Fill, Instrument, Intent, Order, Ticker, VenueId } from '../core/types';
import type { OrderBook } from '../core/book';

export interface StrategyContext {
  now: number;
  venue: VenueId;
  instruments: Record<string, Instrument>;
  tickers: Record<string, Ticker>;
  books: Record<string, OrderBook>;
  /** Latest candles per symbol, oldest first. Only populated on timer ticks. */
  candles: Record<string, Candle[]>;
  balances: Balance[];
  resting: Order[];
  /** base asset → mid price in quote */
  prices: Record<string, string>;
  quote: string;
  equityQuote: string;
}

export interface StrategyStatus {
  phase: 'idle' | 'running' | 'halted';
  haltedReason?: string;
  summary: Record<string, string | number>;
}

export interface FeasibilityIssue {
  level: 'error' | 'warn' | 'info';
  message: string;
}

export interface Feasibility {
  ok: boolean;
  issues: FeasibilityIssue[];
  /** Adjusted configuration that would work (e.g. fewer grid levels). */
  suggested?: Record<string, unknown>;
}

export interface StrategyConfig {
  venue: VenueId;
  /** Strategy-specific parameters. */
  params: Record<string, unknown>;
}

export interface Strategy<S = unknown> {
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly timeSensitive: boolean;
  readonly defaultParams: Record<string, unknown>;
  config: StrategyConfig;
  state: S;
  status: StrategyStatus;
  /** Human-readable parameter schema, consumed by the UI to render a form. */
  readonly schema: ParamSpec[];

  symbols(): string[];
  loadState(state: S): void;
  reset(): void;
  start(): void;
  halt(reason: string): void;
  resume(): void;
  onTick(ctx: StrategyContext): Intent[];
  onTimer(ctx: StrategyContext): Intent[];
  onFill(ctx: StrategyContext, fill: Fill, order: Order): Intent[];
  onOrderUpdate?(ctx: StrategyContext, order: Order): Intent[];
  feasibility(ctx: StrategyContext): Feasibility;
}

export interface ParamSpec {
  key: string;
  label: string;
  type: 'text' | 'number' | 'percent' | 'money' | 'select' | 'symbols';
  step?: number;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
  help?: string;
}

export function param<T>(config: StrategyConfig, key: string, fallback: T): T {
  const v = config.params[key];
  return (v === undefined || v === null || v === '' ? fallback : (v as T)) as T;
}

export function num(config: StrategyConfig, key: string, fallback: number): number {
  const v = Number(config.params[key]);
  return Number.isFinite(v) && config.params[key] !== undefined && config.params[key] !== '' ? v : fallback;
}

export function str(config: StrategyConfig, key: string, fallback: string): string {
  const v = config.params[key];
  return v === undefined || v === null || v === '' ? fallback : String(v);
}

/** Sum of free + locked for an asset. */
export function hold(ctx: StrategyContext, asset: string): string {
  const b = ctx.balances.find((x) => x.asset === asset);
  return b ? (Number(b.free) + Number(b.locked)).toString() : '0';
}

export function free(ctx: StrategyContext, asset: string): string {
  const b = ctx.balances.find((x) => x.asset === asset);
  return b ? b.free : '0';
}
