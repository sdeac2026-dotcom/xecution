/**
 * Inline pre-trade risk gate (paper §6).
 *
 * No strategy may reach the venue without passing `check()`. Every rule is
 * deterministic and synchronous; a rejected intent is journaled and counted.
 * The gate also owns the kill switch: once tripped it rejects everything
 * except reduce-only exits until an explicit `resume()`.
 */
import type { Intent, Instrument, RiskDecision, RiskLimits, RiskRejectReason } from './types';
import { DEFAULT_RISK_LIMITS } from './types';
import { add, bpsDiff, gte, gt, isZero, notional } from './decimal';

export interface RiskContext {
  instrument: Instrument;
  /** Current mid price, when a book is available. */
  mid?: string;
  /** Value of the base asset currently held (quote currency). */
  inventoryQuote: string;
  equity: string;
  dayStartEquity: string;
  consecutiveRejects: number;
  /** Free balances, when known. Missing values skip the balance check. */
  freeQuote?: string;
  freeBase?: string;
  /** True while any order on this venue is in `unknown` state (paper §3). */
  hasUnknownOrders?: boolean;
  now?: number;
}

export class RiskGate {
  limits: RiskLimits;
  halted: { reason: string; ts: number } | null = null;
  private lastPlaceAt = 0;
  private consecutiveRejects = 0;
  /** Counters for the UI. */
  stats = { passed: 0, rejected: 0, byReason: {} as Record<RiskRejectReason, number> };

  constructor(limits: RiskLimits = DEFAULT_RISK_LIMITS) {
    this.limits = { ...limits };
  }

  setLimits(limits: Partial<RiskLimits>): void {
    this.limits = { ...this.limits, ...limits };
  }

  /** Evaluate an intent. Never throws; never has side effects beyond counters. */
  check(intent: Intent, ctx: RiskContext): RiskDecision {
    if (this.halted && !(intent.reduceOnly || intent.type === 'market' && intent.side === 'sell')) {
      return this.reject('halted', this.halted.reason);
    }
    const now = ctx.now ?? Date.now();

    const n = this.orderNotional(intent, ctx);
    if (n !== undefined) {
      if (gt(n, this.limits.maxOrderNotional)) {
        return this.reject('notional_cap', `order ${n} exceeds max ${this.limits.maxOrderNotional}`);
      }
      const minN = ctx.instrument.minNotional;
      if (!isZero(minN) && intent.type !== 'market' && !gte(n, minN)) {
        return this.reject('below_min_notional', `order ${n} below venue minimum ${minN}`);
      }
    }

    if ((intent.type === 'limit' || intent.type === 'post_only') && intent.price && ctx.mid && !isZero(ctx.mid)) {
      const dev = Math.abs(bpsDiff(intent.price, ctx.mid));
      // A strategy may widen the band for intentionally distant resting orders, never beyond 50 %.
      const band = Math.min(intent.priceBandBps ?? this.limits.maxPriceDeviationBps, 5000);
      if (dev > band) {
        return this.reject('fat_finger', `price ${intent.price} is ${dev.toFixed(0)} bps from mid ${ctx.mid} (band ${band})`);
      }
    }

    if (intent.side === 'buy' && !intent.reduceOnly && n !== undefined) {
      const projected = ctx.inventoryQuote === undefined ? n : add(ctx.inventoryQuote, n);
      if (gt(projected, this.limits.maxInventoryQuote)) {
        return this.reject('inventory_cap', `projected inventory ${projected} exceeds max ${this.limits.maxInventoryQuote}`);
      }
    }

    // Balance check: a buy needs quote; a sell needs base.
    if (intent.side === 'buy') {
      if (ctx.freeQuote !== undefined && n !== undefined && gt(n, ctx.freeQuote)) {
        return this.reject('insufficient_balance', `need ${n} ${ctx.instrument.quote}, free ${ctx.freeQuote}`);
      }
    } else if (intent.qty !== undefined && ctx.freeBase !== undefined && gt(intent.qty, ctx.freeBase)) {
      return this.reject('insufficient_balance', `need ${intent.qty} ${ctx.instrument.base}, free ${ctx.freeBase}`);
    }

    if (ctx.consecutiveRejects >= this.limits.maxConsecutiveRejects && !(intent.reduceOnly || intent.side === 'sell')) {
      return this.reject('too_many_rejects', `${ctx.consecutiveRejects} consecutive venue rejections`);
    }

    if (ctx.hasUnknownOrders && !intent.reduceOnly) {
      return this.reject('unknown_orders', 'an earlier order is in unknown state; reconcile first');
    }

    if (!intent.reduceOnly && now - this.lastPlaceAt < this.limits.orderCooldownMs) {
      return this.reject('cooldown', `${this.limits.orderCooldownMs}ms order cooldown`);
    }

    this.stats.passed++;
    if (!intent.reduceOnly) this.lastPlaceAt = now;
    return { ok: true };
  }

  /** Order value in quote currency, or undefined when it cannot be determined. */
  orderNotional(intent: Intent, ctx: RiskContext): string | undefined {
    if (intent.quoteQty !== undefined) return intent.quoteQty;
    if (intent.qty === undefined) return undefined;
    const px = intent.price ?? ctx.mid;
    if (px === undefined) return undefined;
    return notional(px, intent.qty);
  }

  /** Rolling daily drawdown kill switch. Call on every equity update. */
  checkDrawdown(equity: string, dayStartEquity: string): boolean {
    if (isZero(dayStartEquity) || this.halted) return this.halted !== null;
    const floor = Number(dayStartEquity) * (1 - Number(this.limits.maxDailyDrawdownPct) / 100);
    if (Number(equity) < floor) {
      this.trip(`daily drawdown ${((1 - Number(equity) / Number(dayStartEquity)) * 100).toFixed(2)}% exceeds ${this.limits.maxDailyDrawdownPct}%`);
      return true;
    }
    return false;
  }

  /** Current halt reason, if any (getter so callers are not tripped by control-flow narrowing). */
  get haltReason(): string | undefined {
    return this.halted?.reason;
  }

  /** Venue rejected an order: count it; trip after the configured streak. */
  noteVenueReject(detail: string): void {
    this.consecutiveRejects++;
    if (this.consecutiveRejects >= this.limits.maxConsecutiveRejects) {
      this.trip(`${this.consecutiveRejects} consecutive venue rejections (${detail})`);
    }
  }

  noteVenueAck(): void {
    this.consecutiveRejects = 0;
  }

  /** Kill switch. Halts all new risk; reduce-only exits are still allowed. */
  trip(reason: string): void {
    if (this.halted) return;
    this.halted = { reason, ts: Date.now() };
  }

  /** Explicit operator action is required to clear a halt. */
  resume(): boolean {
    if (!this.halted) return false;
    this.halted = null;
    this.consecutiveRejects = 0;
    this.lastPlaceAt = 0;
    return true;
  }

  private reject(reason: RiskRejectReason, detail: string): RiskDecision {
    this.stats.rejected++;
    this.stats.byReason[reason] = (this.stats.byReason[reason] ?? 0) + 1;
    return { ok: false, reason, detail };
  }
}

/** Equity helper: quote balance + Σ base holdings × price. */
export function equityQuote(balances: { asset: string; free: string; locked: string }[], prices: Record<string, string>, quote = 'USDT'): string {
  let total = 0;
  for (const b of balances) {
    const qty = Number(b.free) + Number(b.locked);
    if (qty === 0) continue;
    if (b.asset === quote) {
      total += qty;
      continue;
    }
    const px = prices[b.asset];
    if (px !== undefined) total += qty * Number(px);
  }
  return total.toString();
}

/** Value of a single asset holding in quote currency. */
export function inventoryValue(balance: { free: string; locked: string } | undefined, price: string | undefined): string {
  if (!balance || price === undefined) return '0';
  return ((Number(balance.free) + Number(balance.locked)) * Number(price)).toString();
}

