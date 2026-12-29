/**
 * Order Management System (paper §3).
 *
 * - Deterministic, unique client order ids make placement idempotent.
 * - A strict state machine: terminal states never change, `unknown` is only
 *   ever resolved by reconciliation (query-before-retry).
 * - Identical resting intents are refused (`duplicate`) as a safety net behind
 *   the strategies' own bookkeeping.
 * - Fill deltas are derived from exchange state so that push and poll paths
 *   produce exactly the same events.
 */
import type { ExchangeOrder, Fee, Fill, Intent, Order, OrderRequest, OrderStatus, Side, VenueId } from './types';
import { isResting, isTerminal } from './types';
import { sub, div, isZero, add } from './decimal';

export class VenueError extends Error {
  /** true when the venue explicitly refused (do not retry); false on timeouts/network errors. */
  definitive: boolean;
  code: string | number | undefined;
  constructor(message: string, opts: { definitive: boolean; code?: string | number }) {
    super(message);
    this.name = 'VenueError';
    this.definitive = opts.definitive;
    this.code = opts.code;
  }
}

export interface OmsTransport {
  placeOrder(req: OrderRequest): Promise<{ exchangeOrderId: string; status: OrderStatus; raw?: unknown }>;
  cancelOrder(order: Order): Promise<void>;
  cancelAll(symbol?: string): Promise<void>;
  queryOrder(order: Pick<Order, 'symbol' | 'clientOrderId'>): Promise<ExchangeOrder | null>;
  openOrders(symbol?: string): Promise<ExchangeOrder[]>;
}

export type OmsEvent =
  | { kind: 'submit'; order: Order }
  | { kind: 'ack'; order: Order }
  | { kind: 'update'; order: Order }
  | { kind: 'reject'; order: Order }
  | { kind: 'cancel'; order: Order }
  | { kind: 'fill'; order: Order; fill: Fill };

export interface OmsOptions {
  venue?: VenueId;
  placeTimeoutMs?: number;
  clientIdFactory?: () => string;
  now?: () => number;
}

let counter = 0;

/** Alphanumeric, ≤ 24 chars, unique per process and across reloads. Valid for Binance and OKX. */
export function defaultClientId(): string {
  counter = (counter + 1) % 1679616; // 36^4
  const t = Date.now().toString(36).padStart(9, '0');
  const c = counter.toString(36).padStart(4, '0');
  const r = Math.floor(Math.random() * 1679616).toString(36).padStart(4, '0');
  return `x${t}${c}${r}`;
}

function newOrder(req: OrderRequest, now: number): Order {
  return {
    ...req,
    status: 'submitted',
    filledQty: '0',
    filledQuote: '0',
    avgPrice: '0',
    fees: [],
    createdAt: now,
    updatedAt: now,
    attempts: 1,
  };
}

export class OMS {
  private transport: OmsTransport;
  private opts: Required<OmsOptions>;
  orders = new Map<string, Order>();
  private listeners: Array<(ev: OmsEvent) => void> = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  stats = { placed: 0, rejected: 0, filled: 0, canceled: 0, duplicates: 0, reconciles: 0 };

  constructor(transport: OmsTransport, opts: OmsOptions = {}) {
    this.transport = transport;
    this.opts = {
      venue: opts.venue ?? 'binance',
      placeTimeoutMs: opts.placeTimeoutMs ?? 8000,
      clientIdFactory: opts.clientIdFactory ?? defaultClientId,
      now: opts.now ?? (() => Date.now()),
    };
  }

  onEvent(fn: (ev: OmsEvent) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private emit(ev: OmsEvent): void {
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch (err) {
        console.error('OMS listener error', err);
      }
    }
  }

  /** A resting order with identical economics already exists. */
  findDuplicate(intent: Intent): Order | undefined {
    for (const o of this.orders.values()) {
      if (!isResting(o.status) && o.status !== 'submitted') continue;
      if (
        o.strategyId === intent.strategyId &&
        o.symbol === intent.symbol &&
        o.side === intent.side &&
        o.type === intent.type &&
        o.price === intent.price &&
        o.qty === intent.qty &&
        o.quoteQty === intent.quoteQty
      ) {
        return o;
      }
    }
    return undefined;
  }

  /**
   * Place an order. Idempotent: an identical resting order is returned as-is.
   * Never throws for venue rejections — those become `rejected` orders.
   */
  async submit(intent: Intent, opts: { allowDuplicate?: boolean } = {}): Promise<Order> {
    const dup = this.findDuplicate(intent);
    if (dup && !opts.allowDuplicate) {
      this.stats.duplicates++;
      return dup;
    }
    const req: OrderRequest = { ...intent, clientOrderId: this.opts.clientIdFactory() };
    const order = newOrder(req, this.opts.now());
    this.orders.set(order.clientOrderId, order);
    this.emit({ kind: 'submit', order });
    void this.send(order);
    return order;
  }

  private async send(order: Order): Promise<void> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // We do not know whether the venue received it: reconcile by client id.
      this.transition(order, 'unknown', 'placement timeout');
    }, this.opts.placeTimeoutMs);
    try {
      const ack = await this.transport.placeOrder(order);
      clearTimeout(timer);
      if (timedOut) {
        // Late ack after we already marked unknown: apply it, it is authoritative.
        this.applyAck(order, ack);
        return;
      }
      this.applyAck(order, ack);
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) return;
      if (err instanceof VenueError && err.definitive) {
        order.error = `${err.code ?? ''} ${err.message}`.trim();
        this.transition(order, 'rejected', order.error);
        this.stats.rejected++;
        this.emit({ kind: 'reject', order });
      } else {
        order.error = err instanceof Error ? err.message : String(err);
        this.transition(order, 'unknown', order.error ?? 'send failed');
      }
    }
  }

  private applyAck(order: Order, ack: { exchangeOrderId: string; status: OrderStatus }): void {
    if (isTerminal(order.status) && order.status !== 'rejected') {
      // Already resolved through reconciliation; ack carries nothing new.
      return;
    }
    order.exchangeOrderId = ack.exchangeOrderId;
    order.attempts = 1;
    const st = ack.status;
    this.transition(order, st, 'ack');
    if (order.status === 'rejected') {
      this.stats.rejected++;
      this.emit({ kind: 'reject', order });
    } else if (order.status === 'filled') {
      // A market order may be fully filled in the ack. Fetch authoritative fill data.
      void this.reconcileOrder(order);
    } else {
      this.emit({ kind: 'ack', order });
    }
  }

  /** Guarded state transition. */
  transition(order: Order, next: OrderStatus, why: string): boolean {
    const cur = order.status;
    if (cur === next) return false;
    if (isTerminal(cur)) return false;
    const allowed: Record<OrderStatus, OrderStatus[]> = {
      submitted: ['open', 'partial', 'filled', 'canceled', 'expired', 'rejected', 'unknown'],
      open: ['partial', 'filled', 'canceled', 'expired', 'unknown'],
      partial: ['filled', 'canceled', 'expired', 'unknown'],
      unknown: ['open', 'partial', 'filled', 'canceled', 'expired', 'rejected'],
      filled: [],
      canceled: [],
      expired: [],
      rejected: [],
    };
    if (!allowed[cur].includes(next)) return false;
    order.status = next;
    order.updatedAt = this.opts.now();
    order.error = next === 'unknown' ? why : order.error;
    return true;
  }

  async cancel(clientOrderId: string): Promise<Order | undefined> {
    const order = this.orders.get(clientOrderId);
    if (!order || isTerminal(order.status)) return order;
    try {
      await this.transport.cancelOrder(order);
      // Do not assume: the venue may have filled it in the race. Reconcile.
      await this.reconcileOrder(order);
    } catch (err) {
      if (err instanceof VenueError && err.definitive) {
        // "Unknown order" on cancel usually means it is already gone.
        await this.reconcileOrder(order);
      } else {
        throw err;
      }
    }
    return order;
  }

  async cancelAll(symbol?: string): Promise<number> {
    await this.transport.cancelAll(symbol);
    const targets = [...this.orders.values()].filter((o) => (!symbol || o.symbol === symbol) && !isTerminal(o.status));
    for (const o of targets) {
      this.transition(o, 'unknown', 'cancel-all sent');
    }
    // Reconcile each; whatever the venue says is the truth.
    await Promise.all(targets.map((o) => this.reconcileOrder(o).catch(() => undefined)));
    return targets.length;
  }

  /**
   * Map venue state onto an order, emitting fill events for any delta.
   * This is the single place where fills are recognised.
   */
  applyExchangeOrder(order: Order, exo: ExchangeOrder): Fill | null {
    if (isTerminal(order.status)) return null;
    const prevQty = order.filledQty;
    const prevQuote = order.filledQuote;
    const prevFees = order.fees;
    order.exchangeOrderId = exo.exchangeOrderId || order.exchangeOrderId;
    order.filledQty = exo.executedQty;
    order.filledQuote = exo.cummulativeQuoteQty;
    order.avgPrice = isZero(exo.executedQty) ? '0' : div(exo.cummulativeQuoteQty, exo.executedQty);
    order.fees = exo.fees.length ? exo.fees.map((f) => ({ ...f })) : order.fees;

    let fill: Fill | null = null;
    if (!isZero(exo.executedQty) && parseFloat(exo.executedQty) > parseFloat(prevQty)) {
      const dq = sub(exo.executedQty, prevQty);
      const dQuote = sub(exo.cummulativeQuoteQty, prevQuote);
      const px = isZero(dq) ? '0' : div(dQuote, dq);
      const feeDelta = diffFees(prevFees, order.fees)[0];
      fill = {
        id: `${exo.exchangeOrderId}-${exo.updateTime}`,
        venue: order.venue,
        symbol: order.symbol,
        side: order.side as Side,
        price: px,
        qty: dq,
        quoteQty: dQuote,
        fee: feeDelta?.amount ?? '0',
        feeAsset: feeDelta?.asset ?? '',
        time: exo.updateTime || order.updatedAt,
        clientOrderId: order.clientOrderId,
        exchangeOrderId: exo.exchangeOrderId,
        source: 'poll',
      };
      this.stats.filled++;
      this.emit({ kind: 'fill', order, fill });
    }

    const next = exo.status;
    const before = order.status;
    this.transition(order, next, 'reconcile');
    if (fill || before !== order.status) this.emit({ kind: 'update', order });
    if (order.status === 'canceled') this.stats.canceled++;
    return fill;
  }

  /** Query the venue for one order and apply the result. */
  async reconcileOrder(order: Order): Promise<void> {
    this.stats.reconciles++;
    let exo: ExchangeOrder | null = null;
    try {
      exo = await this.transport.queryOrder(order);
    } catch (err) {
      if (err instanceof VenueError && err.definitive) {
        // Venue does not know the order: if it never got an id, it never arrived.
        if (!order.exchangeOrderId && order.status === 'unknown') {
          this.transition(order, 'rejected', `venue does not know order: ${err.message}`);
          this.emit({ kind: 'reject', order });
          return;
        }
      }
      throw err;
    }
    if (!exo) {
      if (order.status === 'unknown' && !order.exchangeOrderId) {
        this.transition(order, 'rejected', 'venue has no record of order');
        this.emit({ kind: 'reject', order });
      }
      return;
    }
    this.applyExchangeOrder(order, exo);
  }

  /**
   * Reconcile everything non-terminal. Unknown orders are always resolved
   * first because they gate new placements (paper §3).
   */
  async reconcile(symbol?: string): Promise<{ checked: number; unknowns: number }> {
    const targets = [...this.orders.values()].filter((o) => !isTerminal(o.status) && (!symbol || o.symbol === symbol));
    const unknowns = targets.filter((o) => o.status === 'unknown');
    for (const o of unknowns) await this.reconcileOrder(o).catch(() => undefined);
    const rest = targets.filter((o) => o.status !== 'unknown');
    await Promise.all(rest.map((o) => this.reconcileOrder(o).catch(() => undefined)));
    return { checked: targets.length, unknowns: unknowns.length };
  }

  /** Discover orders resting on the venue that we do not know about (e.g. after a reload). */
  async adoptOpenOrders(symbol?: string): Promise<Order[]> {
    const open = await this.transport.openOrders(symbol);
    const adopted: Order[] = [];
    for (const exo of open) {
      const coid = exo.clientOrderId;
      const known = coid ? this.orders.get(coid) : undefined;
      if (known) {
        this.applyExchangeOrder(known, exo);
        continue;
      }
      const order: Order = {
        clientOrderId: coid ?? `adopted-${exo.exchangeOrderId}`,
        venue: this.opts.venue,
        symbol: exo.symbol,
        side: exo.side,
        type: exo.type,
        price: exo.price,
        qty: exo.origQty,
        status: 'submitted',
        filledQty: '0',
        filledQuote: '0',
        avgPrice: '0',
        fees: [],
        strategyId: 'adopted',
        reason: 'adopted from venue after reconnect',
        createdAt: exo.time,
        updatedAt: this.opts.now(),
        attempts: 0,
        exchangeOrderId: exo.exchangeOrderId,
      };
      this.orders.set(order.clientOrderId, order);
      this.applyExchangeOrder(order, exo);
      adopted.push(order);
    }
    return adopted;
  }

  startPolling(intervalMs = 1500): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.reconcile().catch(() => undefined);
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  get resting(): Order[] {
    return [...this.orders.values()].filter((o) => isResting(o.status) || o.status === 'submitted');
  }

  get unknown(): Order[] {
    return [...this.orders.values()].filter((o) => o.status === 'unknown');
  }

  get history(): Order[] {
    return [...this.orders.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Drop terminal orders older than `ageMs` from memory (the journal keeps them). */
  prune(ageMs = 24 * 3600_000): number {
    const cutoff = this.opts.now() - ageMs;
    let n = 0;
    for (const [id, o] of this.orders) {
      if (isTerminal(o.status) && o.updatedAt < cutoff) {
        this.orders.delete(id);
        n++;
      }
    }
    return n;
  }
}

/** Per-asset difference between two cumulative fee lists (a → b). */
export function diffFees(a: Fee[], b: Fee[]): Fee[] {
  const out: Fee[] = [];
  const prev = new Map(a.map((f) => [f.asset, f.amount]));
  for (const f of b) {
    const before = prev.get(f.asset);
    if (before !== undefined && Number(before) === Number(f.amount)) {
      prev.delete(f.asset);
      continue;
    }
    out.push({ asset: f.asset, amount: before === undefined ? f.amount : sub(f.amount, before) });
    prev.delete(f.asset);
  }
  return out;
}
