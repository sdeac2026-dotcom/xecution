/**
 * Venue adapter contract. Everything the execution node needs from an
 * exchange, expressed in venue-neutral terms. Adapters are responsible for
 * signing, rate limiting, reconnects and normalisation.
 */
import type {
  AccountInfo,
  Balance,
  Candle,
  Credentials,
  ExchangeOrder,
  Instrument,
  MarketEvent,
  Order,
  OrderRequest,
  OrderStatus,
  ProbeResult,
  VenueId,
} from '../core/types';
import type { RateLimiter } from '../core/ratelimit';

export interface AdapterCapabilities {
  /** Orders can be entered over a persistent WebSocket (lower latency, no CORS preflight). */
  wsOrderEntry: boolean;
  /** Fills are pushed by the venue (otherwise the OMS polls `queryOrder`). */
  pushFills: boolean;
  /** Whether the venue can cancel resting orders itself when we go silent. */
  deadMansSwitch: 'native' | 'client' | 'none';
  /** Maker-only limit orders supported. */
  postOnly: boolean;
  /** Market buy can be specified by quote amount. */
  marketBuyByQuote: boolean;
  /** Venue can report the API key's permission level (used to refuse withdraw-enabled keys). */
  reportsPermissions: boolean;
}

export interface OrderAck {
  exchangeOrderId: string;
  status: OrderStatus;
}

/** Push-fill callback: adapter → OMS whenever the venue reports an order update. */
export type FillHandler = (exo: ExchangeOrder) => void;
export type ConnectionHandler = (state: 'open' | 'closed' | 'reconnected') => void;

export interface ExchangeAdapter {
  readonly venue: VenueId;
  readonly capabilities: AdapterCapabilities;
  readonly limiter: RateLimiter;
  /** Server time minus local time at last sync (ms). */
  clockOffsetMs: number;

  /** Unauthenticated connectivity diagnostics. */
  probe(): Promise<ProbeResult>;
  /** Verify credentials, enforce permission policy, return account info. */
  unlock(creds: Credentials): Promise<AccountInfo>;
  lock(): void;
  readonly unlocked: boolean;

  loadInstruments(symbols: string[]): Promise<Instrument[]>;
  instruments(): Instrument[];

  watchMarket(symbols: string[], onEvent: (ev: MarketEvent) => void): Promise<void>;
  unwatchMarket(): void;
  fetchCandles(symbol: string, interval: string, limit: number): Promise<Candle[]>;

  onFill(fn: FillHandler): void;
  onConnection(fn: ConnectionHandler): void;
  isConnected(): boolean;

  /** OMS transport surface. */
  placeOrder(req: OrderRequest): Promise<OrderAck>;
  cancelOrder(order: Order): Promise<void>;
  cancelAll(symbol?: string): Promise<void>;
  queryOrder(order: Pick<Order, 'symbol' | 'clientOrderId' | 'exchangeOrderId'>): Promise<ExchangeOrder | null>;
  openOrders(symbol?: string): Promise<ExchangeOrder[]>;
  balances(): Promise<Balance[]>;
  accountInfo(): Promise<AccountInfo>;

  disconnect(): Promise<void>;
}

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}

/**
 * Paper §6 — segregated capital topology: refuse keys that can move money
 * out. Trading must be allowed; withdrawals must not be.
 */
export function enforcePermissionPolicy(info: Pick<AccountInfo, 'canTrade' | 'canWithdraw'>, venue: VenueId): void {
  if (info.canWithdraw) {
    throw new PermissionError(
      `${venue}: this API key has withdrawal permission. Xecution refuses to use it. Create a key with trading only (no withdrawals) and try again.`,
    );
  }
  if (!info.canTrade) {
    throw new PermissionError(`${venue}: this API key cannot trade. Enable "trade" permission (and nothing more) on the key.`);
  }
}

/** Parse "123.45000000" style strings into a number safely. */
export function num(x: unknown): number {
  if (x === undefined || x === null) return 0;
  const n = typeof x === 'number' ? x : Number(x);
  return Number.isFinite(n) ? n : 0;
}
