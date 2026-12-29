/**
 * Token-bucket rate limiter with a reserved priority band (paper §3).
 *
 * Band A (30 % of capacity) is reserved for cancellations, reduce-only exits
 * and emergency flatten commands and is never consumed by opening trades.
 * Band B (the remaining 70 %) serves new placements and quote updates.
 *
 * Two independent buckets per interval: a general request budget and a
 * stricter order-placement budget (venues limit both).
 */
export type BucketKind = 'request' | 'order';
export type Priority = 'cancel' | 'place';

export interface RateLimitSpec {
  /** Maximum tokens in the bucket (= venue limit per interval). */
  capacity: number;
  /** Interval in ms over which the venue counts. */
  intervalMs: number;
  /** Fraction of capacity reserved for `cancel` priority (0.3 = 30 %). */
  reserveForCancel: number;
}

export class TokenBucket {
  private spec: RateLimitSpec;
  private tokens: number;
  private lastRefill: number;
  /** Waiters, highest priority first. */
  private waiters: Array<{ priority: Priority; resolve: (waitMs: number) => void; enqueuedAt: number }> = [];

  constructor(spec: RateLimitSpec, now = Date.now()) {
    this.spec = spec;
    this.tokens = spec.capacity;
    this.lastRefill = now;
  }

  /** Tokens available to a given priority right now. */
  available(priority: Priority, now = Date.now()): number {
    this.refill(now);
    if (priority === 'cancel') return Math.floor(this.tokens);
    const reserve = this.spec.capacity * this.spec.reserveForCancel;
    return Math.max(0, Math.floor(this.tokens - reserve));
  }

  /**
   * Resolve when a token is granted. Resolves with the wait time (0 if
   * immediately available). Never rejects.
   */
  acquire(priority: Priority, now = Date.now()): Promise<number> {
    if (this.available(priority, now) > 0 && this.waiters.length === 0) {
      this.consume();
      return Promise.resolve(0);
    }
    return new Promise((resolve) => {
      this.waiters.push({ priority, resolve, enqueuedAt: now });
      this.waiters.sort((a, b) => (a.priority === b.priority ? a.enqueuedAt - b.enqueuedAt : a.priority === 'cancel' ? -1 : 1));
      this.pump();
    });
  }

  /** How long a waiter of `priority` would wait from `now`, in ms (0 = now). */
  eta(priority: Priority, now = Date.now()): number {
    this.refill(now);
    const reserve = priority === 'cancel' ? 0 : this.spec.capacity * this.spec.reserveForCancel;
    const usable = this.tokens - reserve;
    if (usable >= 1) return 0;
    const needed = 1 - usable;
    return (needed / this.spec.capacity) * this.spec.intervalMs;
  }

  /** Reflect a venue-reported usage so we stay in sync with its counters. */
  syncFromUsage(used: number, now = Date.now()): void {
    this.refill(now);
    const implied = this.spec.capacity - used;
    if (implied < this.tokens) this.tokens = Math.max(0, implied);
  }

  private consume(): void {
    this.tokens -= 1;
  }

  private refill(now: number): void {
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed === 0) return;
    this.tokens = Math.min(this.spec.capacity, this.tokens + (elapsed / this.spec.intervalMs) * this.spec.capacity);
    this.lastRefill = now;
  }

  private pump(): void {
    const now = Date.now();
    this.refill(now);
    while (this.waiters.length) {
      const next = this.waiters[0]!;
      // A `place` may take a token only while the reserved cancel band stays intact afterwards.
      const ok = next.priority === 'cancel' ? this.tokens >= 1 : this.tokens - 1 >= this.spec.capacity * this.spec.reserveForCancel - 1e-9;
      if (!ok) break;
      this.waiters.shift();
      this.consume();
      next.resolve(now - next.enqueuedAt);
    }
    if (this.waiters.length) {
      const ms = Math.min(250, this.eta(this.waiters[0]!.priority, now) + 5);
      setTimeout(() => this.pump(), Math.max(5, ms));
    }
  }
}

/**
 * Venue rate limiter: a request bucket and an order bucket, each with the
 * reserved cancel band. `acquire()` returns once both buckets grant a token.
 */
export class RateLimiter {
  private buckets: Record<BucketKind, TokenBucket>;
  /** Set when the venue answers 429 / 418 so callers can back off globally. */
  backoffUntil = 0;

  constructor(specs: Partial<Record<BucketKind, RateLimitSpec>>) {
    this.buckets = {
      request: new TokenBucket(specs.request ?? { capacity: 600, intervalMs: 60_000, reserveForCancel: 0.3 }),
      order: new TokenBucket(specs.order ?? { capacity: 50, intervalMs: 10_000, reserveForCancel: 0.3 }),
    };
  }

  async acquire(kind: 'order' | 'read', priority: Priority = 'place'): Promise<void> {
    if (Date.now() < this.backoffUntil) {
      await sleep(this.backoffUntil - Date.now());
    }
    const jobs: Promise<number>[] = [this.buckets.request.acquire(priority)];
    if (kind === 'order') jobs.push(this.buckets.order.acquire(priority));
    const waits = await Promise.all(jobs);
    const maxWait = Math.max(...waits);
    if (maxWait > 0) await sleep(0); // yield so higher-priority work interleaves fairly
  }

  /** Called on HTTP 429/418 or venue rate-limit error codes. */
  noteRateLimitHit(retryAfterMs: number): void {
    this.backoffUntil = Math.max(this.backoffUntil, Date.now() + Math.max(retryAfterMs, 1000));
  }

  /** Feed venue-reported counters (e.g. Binance `rateLimits` in responses). */
  sync(kind: BucketKind, used: number, capacity?: number): void {
    this.buckets[kind].syncFromUsage(used);
    void capacity;
  }

  snapshot(): Record<BucketKind, { cancel: number; place: number }> {
    return {
      request: { cancel: this.buckets.request.available('cancel'), place: this.buckets.request.available('place') },
      order: { cancel: this.buckets.order.available('cancel'), place: this.buckets.order.available('place') },
    };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
