/**
 * Strategy registry: the single place the engine, the UI and the backtester
 * all consult to instantiate strategies.
 */
import type { VenueId } from '../core/types';
import type { Strategy } from './types';
import { GridStrategy } from './grid';
import { DcaStrategy } from './dca';
import { MomentumStrategy } from './momentum';
import { RebalanceStrategy } from './rebalance';

export type StrategyKind = 'grid' | 'dca' | 'momentum' | 'rebalance';

const FACTORIES: Record<StrategyKind, new (c: { venue: VenueId; params: Record<string, unknown> }) => Strategy<unknown>> = {
  grid: GridStrategy as unknown as new (c: { venue: VenueId; params: Record<string, unknown> }) => Strategy<unknown>,
  dca: DcaStrategy as unknown as new (c: { venue: VenueId; params: Record<string, unknown> }) => Strategy<unknown>,
  momentum: MomentumStrategy as unknown as new (c: { venue: VenueId; params: Record<string, unknown> }) => Strategy<unknown>,
  rebalance: RebalanceStrategy as unknown as new (c: { venue: VenueId; params: Record<string, unknown> }) => Strategy<unknown>,
};

export const STRATEGY_KINDS: StrategyKind[] = ['dca', 'grid', 'momentum', 'rebalance'];

export function createStrategy(kind: StrategyKind, venue: VenueId, params: Record<string, unknown> = {}, state?: unknown): Strategy<unknown> {
  const factory = FACTORIES[kind];
  if (!factory) throw new Error(`unknown strategy: ${kind}`);
  const s = new factory({ venue, params });
  if (state !== undefined && state !== null) s.loadState(state);
  return s;
}

/** Venue-native symbol names for the default universe. */
export function defaultSymbols(venue: VenueId): { btc: string; basket: string } {
  return venue === 'okx' ? { btc: 'BTC-USDT', basket: 'BTC-USDT,ETH-USDT,SOL-USDT' } : { btc: 'BTCUSDT', basket: 'BTCUSDT,ETHUSDT,SOLUSDT' };
}

/** Default parameters for a strategy on a given venue (symbols follow the venue's naming). */
export function defaultParamsFor(kind: StrategyKind, venue: VenueId): Record<string, unknown> {
  const s = createStrategy(kind, venue);
  const d = { ...s.defaultParams };
  const { btc, basket } = defaultSymbols(venue);
  if ('symbol' in d) d['symbol'] = btc;
  if ('basket' in d) d['basket'] = basket;
  if ('weights' in d) d['weights'] = venue === 'okx' ? 'BTC-USDT:50,ETH-USDT:50' : 'BTCUSDT:50,ETHUSDT:50';
  return d;
}

/** Metadata for UI forms and docs. */
export function strategyMeta(kind: StrategyKind, venue: VenueId = 'binance') {
  const s = createStrategy(kind, venue);
  return { kind: s.kind, title: s.title, description: s.description, schema: s.schema, defaultParams: defaultParamsFor(kind, venue), timeSensitive: s.timeSensitive };
}

export { GridStrategy, DcaStrategy, MomentumStrategy, RebalanceStrategy };
export type { GridStrategy as GridStrategyType } from './grid';
