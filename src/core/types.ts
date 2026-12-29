/**
 * Core vocabulary shared by the execution node, the exchange adapters, the
 * strategies, the backtester and the UI.
 *
 * Money is always carried as decimal strings (never JS numbers) on the hot
 * path; see `decimal.ts` for the helpers that operate on them.
 */

export type VenueId = 'binance' | 'okx';

export type Side = 'buy' | 'sell';

/** `post_only` = maker-only limit (rejected if it would cross). */
export type OrdType = 'market' | 'limit' | 'post_only';

export type OrderStatus =
  | 'submitted' // sent to the venue, no ack yet
  | 'open' // acknowledged, resting on the book
  | 'partial' // acknowledged, partially filled, still resting
  | 'filled' // completely filled
  | 'canceled' // cancelled by us or the venue
  | 'expired' // time-in-force expired / post-only rejected
  | 'rejected' // venue refused the order
  | 'unknown'; // timeout / disconnect: must be reconciled before any retry

export const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set(['filled', 'canceled', 'expired', 'rejected']);

export function isTerminal(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isResting(status: OrderStatus): boolean {
  return status === 'open' || status === 'partial';
}

/** Static instrument metadata (lot size, tick size, minimums) from the venue. */
export interface Instrument {
  venue: VenueId;
  /** Venue-native symbol, e.g. `BTCUSDT` (Binance) or `BTC-USDT` (OKX). */
  symbol: string;
  base: string;
  quote: string;
  tickSize: string;
  stepSize: string;
  minQty: string;
  /** Minimum order value in quote currency ("5" = 5 USDT on Binance; "0" if none). */
  minNotional: string;
  /** Fee tier per side, as a fraction (0.001 = 0.1 %). Taken from the account when known. */
  makerFee: string;
  takerFee: string;
}

export interface Balance {
  asset: string;
  free: string;
  locked: string;
}

export interface Ticker {
  symbol: string;
  bid: string;
  bidQty: string;
  ask: string;
  askQty: string;
  /** (bid + ask) / 2 */
  mid: string;
  /** Exchange event timestamp (ms) if provided, else local receive time. */
  ts: number;
}

export interface Candle {
  /** Open time, ms since epoch */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Normalised market event emitted by every adapter's data gateway. */
export type MarketEvent =
  | { kind: 'ticker'; venue: VenueId; ticker: Ticker }
  | { kind: 'book'; venue: VenueId; symbol: string; seq: number; bids: [string, string][]; asks: [string, string][] }
  | { kind: 'candle'; venue: VenueId; symbol: string; interval: string; candle: Candle };

/** What a strategy wants to do. Strategies never talk to the venue directly. */
export interface Intent {
  strategyId: string;
  venue: VenueId;
  symbol: string;
  side: Side;
  type: OrdType;
  /** Limit price (required for limit/post_only). */
  price?: string;
  /** Quantity in base asset. Exactly one of qty / quoteQty must be set. */
  qty?: string;
  /** Spend/receive amount in quote asset (market buys). */
  quoteQty?: string;
  reduceOnly?: boolean;
  /**
   * Widest price deviation from mid this intent may legitimately have (bps).
   * Strategies whose orders rest far from mid (grids) declare their band;
   * anything without one is held to the global fat-finger limit.
   */
  priceBandBps?: number;
  /** Human-readable reason, journaled with the order. */
  reason: string;
}

export interface OrderRequest extends Intent {
  clientOrderId: string;
}

export interface Fee {
  asset: string;
  amount: string;
}

export interface Order extends OrderRequest {
  status: OrderStatus;
  filledQty: string;
  filledQuote: string;
  avgPrice: string;
  fees: Fee[];
  exchangeOrderId?: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  /** Number of times the OMS has attempted to place this order. */
  attempts: number;
}

export interface Fill {
  id: string;
  venue: VenueId;
  symbol: string;
  side: Side;
  price: string;
  qty: string;
  quoteQty: string;
  fee: string;
  feeAsset: string;
  time: number;
  clientOrderId?: string;
  exchangeOrderId?: string;
  /** True when the fill came from a user-data push rather than reconciliation. */
  source: 'push' | 'poll';
}

/** Venue-side order state as returned by query/openOrders, normalised. */
export interface ExchangeOrder {
  exchangeOrderId: string;
  clientOrderId?: string;
  symbol: string;
  side: Side;
  type: OrdType;
  price: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: OrderStatus;
  time: number;
  updateTime: number;
  fees: Fee[];
}

export interface AccountInfo {
  venue: VenueId;
  canTrade: boolean;
  canWithdraw: boolean;
  canDeposit: boolean;
  balances: Balance[];
  makerFee?: string;
  takerFee?: string;
  /** Account type label as reported by the venue (e.g. SPOT). */
  accountType?: string;
}

export interface Credentials {
  venue: VenueId;
  apiKey: string;
  secret: string;
  passphrase?: string;
  /** Binance only: when true the `secret` is a base64 Ed25519 private key (32-byte seed). */
  keyType: 'hmac' | 'ed25519';
  /** OKX only: use the simulated (demo) environment. */
  demo?: boolean;
}

export type ProbeCheck = 'rest' | 'cors' | 'clock' | 'websocket' | 'instruments';

export interface ProbeCheckResult {
  check: ProbeCheck;
  ok: boolean;
  detail: string;
  ms?: number;
}

export interface ProbeResult {
  venue: VenueId;
  ok: boolean;
  checks: ProbeCheckResult[];
  /** serverTime - localTime at probe time (ms). Applied to all signed requests. */
  clockOffsetMs: number;
}

export type NodePhase = 'locked' | 'ready' | 'running' | 'halted' | 'offline';

export interface RiskLimits {
  /** Hard cap on any single order's value in quote currency. */
  maxOrderNotional: string;
  /** Reject limit orders whose price deviates more than this from mid (basis points). */
  maxPriceDeviationBps: number;
  /** Max value of any single base asset we are allowed to hold, in quote currency. */
  maxInventoryQuote: string;
  /** Halt everything if 24h PnL falls below -X % of day-start equity. */
  maxDailyDrawdownPct: string;
  /** Halt a strategy after N consecutive venue rejections. */
  maxConsecutiveRejects: number;
  /** Min gap between two order placements (ms) — protects the rate budget. */
  orderCooldownMs: number;
}

export const DEFAULT_RISK_LIMITS: RiskLimits = {
  maxOrderNotional: '25',
  maxPriceDeviationBps: 300,
  maxInventoryQuote: '100',
  maxDailyDrawdownPct: '10',
  maxConsecutiveRejects: 3,
  orderCooldownMs: 1500,
};

export type RiskRejectReason =
  | 'halted'
  | 'notional_cap'
  | 'below_min_notional'
  | 'fat_finger'
  | 'inventory_cap'
  | 'insufficient_balance'
  | 'too_many_rejects'
  | 'cooldown'
  | 'duplicate'
  | 'unknown_orders';

export interface RiskDecision {
  ok: boolean;
  reason?: RiskRejectReason;
  detail?: string;
}

export type JournalEventType =
  | 'NODE_START' | 'NODE_STOP' | 'NODE_HALT' | 'NODE_RESUME' | 'DEAD_MAN_SWITCH'
  | 'UNLOCK' | 'LOCK'
  | 'STRATEGY_START' | 'STRATEGY_STOP' | 'STRATEGY_HALT'
  | 'INTENT' | 'RISK_REJECT' | 'ORDER_SUBMIT' | 'ORDER_ACK' | 'ORDER_UPDATE' | 'ORDER_REJECT' | 'ORDER_CANCEL'
  | 'FILL' | 'RECONCILE_OK' | 'RECONCILE_MISMATCH' | 'BALANCE_SNAPSHOT' | 'ERROR' | 'INFO';

export interface JournalEvent<T = unknown> {
  seq: number;
  ts: number;
  type: JournalEventType;
  payload: T;
  /** Hash chain making the log tamper-evident (see journal.ts). */
  prevHash: string;
  hash: string;
}

export interface MetricsSnapshot {
  /** Round-trip latency of order placement, ms. */
  orderLatency: { p50: number; p95: number; p99: number; n: number };
  /** Market-data event processing latency, ms. */
  tickLatency: { p50: number; p95: number; n: number };
  /** Average mid-price move after a fill, as a signed fraction of fill price, by horizon. */
  markout: { '100ms'?: number; '1s'?: number; '10s'?: number; n: number };
  /** Cumulative fees paid by asset. */
  fees: Record<string, string>;
  counters: {
    ordersPlaced: number;
    ordersRejected: number;
    riskRejects: number;
    fills: number;
    reconcileMismatches: number;
    reconnects: number;
    rateLimitHits: number;
    wsMessages: number;
  };
}
