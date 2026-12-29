/**
 * Local L2 order book mirror (paper §2.1).
 *
 * Maintains price levels from snapshot + incremental deltas and validates
 * sequence continuity. Any gap or out-of-order update marks the book `stale`
 * and raises `onGap` so the data gateway can resnapshot. Strategies must treat
 * a stale book as "no data".
 *
 * Supported protocols:
 *  - Binance spot `@depth` diff streams (`U`/`u` first/final update id).
 *  - OKX `books` / `books-l2-tbt` channels (`prevSeqId`/`seqId`).
 *  - Plain snapshots (Binance `@depth20` partial book, OKX `books5`), where
 *    only monotonicity of the sequence id can be checked.
 */
import type { MarketEvent } from './types';
import Big from 'big.js';

/** Canonical key for a price: '100.0' and '100' must address the same level. */
function norm(p: string): string {
  return new Big(p).toString();
}


export type Level = [price: string, qty: string];
export type BookState = 'empty' | 'syncing' | 'ready' | 'stale';

interface Side {
  /** price -> qty */
  levels: Map<string, string>;
  /** sorted prices: bids descending, asks ascending */
  prices: string[];
}

function cmpPrice(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  return na === nb ? 0 : na < nb ? -1 : 1;
}

export class OrderBook {
  readonly symbol: string;
  state: BookState = 'empty';
  lastSeq = 0;
  /** Monotonic counter of gaps detected (for metrics). */
  gaps = 0;
  onGap?: (reason: string) => void;
  onReady?: () => void;

  private bids: Side = { levels: new Map(), prices: [] };
  private asks: Side = { levels: new Map(), prices: [] };
  private maxLevels: number;
  /** Binance diff protocol: events buffered while the snapshot is in flight. */
  private pending: Array<{ U: number; u: number; bids: Level[]; asks: Level[] }> = [];
  private pendingSince = 0;

  constructor(symbol: string, opts: { maxLevels?: number } = {}) {
    this.symbol = symbol;
    this.maxLevels = opts.maxLevels ?? 2000;
  }

  /** Mark that a snapshot has been requested; deltas are buffered meanwhile. */
  beginSync(): void {
    this.state = 'syncing';
    this.pending = [];
    this.pendingSince = Date.now();
    this.bids = { levels: new Map(), prices: [] };
    this.asks = { levels: new Map(), prices: [] };
    this.lastSeq = 0;
  }

  /** Snapshot from the venue. `seq` is the venue's last update id. */
  applySnapshot(bids: Level[], asks: Level[], seq: number): void {
    this.bids = makeSide(bids, 'desc', this.maxLevels);
    this.asks = makeSide(asks, 'asc', this.maxLevels);
    this.lastSeq = seq;
    this.state = 'ready';

    // Binance: apply the buffered diffs that follow the snapshot.
    if (this.pending.length) {
      const buffered = this.pending;
      this.pending = [];
      for (const ev of buffered) this.applyDiff(ev.U, ev.u, ev.bids, ev.asks);
    }
    this.onReady?.();
  }

  /**
   * Binance `@depth` diff event. Returns what happened so the gateway can
   * decide to resnapshot.
   */
  applyDiff(firstUpdateId: number, finalUpdateId: number, bids: Level[], asks: Level[]): 'applied' | 'skipped' | 'gap' {
    if (this.state === 'syncing' || this.state === 'empty') {
      this.pending.push({ U: firstUpdateId, u: finalUpdateId, bids, asks });
      // Never buffer forever: a snapshot that never arrives must not leak.
      if (this.pending.length > 5000 || Date.now() - this.pendingSince > 10_000) {
        this.gap('snapshot timeout while buffering depth diffs');
      }
      return 'skipped';
    }
    if (this.state === 'stale') return 'skipped';

    // Rule 4: drop events that were already covered by the snapshot.
    if (finalUpdateId <= this.lastSeq) return 'skipped';
    // Rule 5/6: continuity — the event must start exactly where we left off.
    // (Binance documents `U <= lastUpdateId+1` for the first event after a snapshot,
    // which is equivalent to "does not skip anything we have not seen".)
    if (firstUpdateId > this.lastSeq + 1) {
      this.gap(`depth gap: expected firstUpdateId<=${this.lastSeq + 1}, got ${firstUpdateId}`);
      return 'gap';
    }
    this.applyLevels(bids, asks);
    this.lastSeq = finalUpdateId;
    return 'applied';
  }

  /**
   * OKX `books` channel message. Snapshot messages have no `prevSeqId`.
   */
  applyOkx(prevSeqId: number | undefined, seqId: number | undefined, bids: Level[], asks: Level[]): 'applied' | 'gap' {
    if (prevSeqId === undefined || seqId === undefined || this.state !== 'ready') {
      this.applySnapshot(bids, asks, seqId ?? 0);
      return 'applied';
    }
    if (prevSeqId !== this.lastSeq) {
      this.gap(`okx seq gap: expected prevSeqId=${this.lastSeq}, got ${prevSeqId}`);
      return 'gap';
    }
    this.applyLevels(bids, asks);
    this.lastSeq = seqId;
    return 'applied';
  }

  /** Partial snapshot (no continuity available): only monotonicity is checked. */
  applyPartialSnapshot(bids: Level[], asks: Level[], seq: number): 'applied' | 'gap' {
    if (this.state === 'ready' && seq < this.lastSeq) {
      this.gap(`partial book went backwards: ${seq} < ${this.lastSeq}`);
      return 'gap';
    }
    this.applySnapshot(bids, asks, seq);
    return 'applied';
  }

  private gap(reason: string): void {
    this.gaps++;
    this.state = 'stale';
    this.pending = [];
    this.onGap?.(reason);
  }

  private applyLevels(bids: Level[], asks: Level[]): void {
    for (const [p, q] of bids) this.setLevel(this.bids, p, q, 'desc');
    for (const [p, q] of asks) this.setLevel(this.asks, p, q, 'asc');
  }

  private setLevel(side: Side, price: string, qty: string, dir: 'asc' | 'desc'): void {
    price = norm(price);
    const isZero = Number(qty) === 0;
    const existing = side.levels.get(price);
    if (isZero) {
      if (existing !== undefined) {
        side.levels.delete(price);
        const i = indexOf(side.prices, price, dir);
        if (i >= 0) side.prices.splice(i, 1);
        else console.warn(`[book] ${this.symbol}: price ${price} missing from index (${dir})`);
      }
      return;
    }
    if (existing === undefined) {
      side.levels.set(price, qty);
      insertSorted(side.prices, price, dir);
      if (side.prices.length > this.maxLevels) {
        // Drop the furthest level from the touch.
        const dropped = side.prices.pop()!;
        side.levels.delete(dropped);
      }
    } else {
      side.levels.set(price, qty);
    }
  }

  get ready(): boolean {
    return this.state === 'ready';
  }

  get bestBid(): Level | undefined {
    return topOf(this.bids, 0);
  }
  get bestAsk(): Level | undefined {
    return topOf(this.asks, 0);
  }

  /** Mid price from the touch, or undefined if either side is empty. */
  get mid(): string | undefined {
    const bid = this.bestBid;
    const ask = this.bestAsk;
    if (!bid || !ask) return undefined;
    const m = (Number(bid[0]) + Number(ask[0])) / 2;
    return m.toString();
  }

  top(n: number): { bids: Level[]; asks: Level[] } {
    return { bids: this.bids.prices.slice(0, n).map((p) => [p, this.bids.levels.get(p)!]), asks: this.asks.prices.slice(0, n).map((p) => [p, this.asks.levels.get(p)!]) };
  }

  /**
   * Multi-level order-book imbalance (paper, Strategy A):
   *   OBI_n = (ΣQ_bid − ΣQ_ask) / (ΣQ_bid + ΣQ_ask)   ∈ [-1, 1]
   */
  obi(n = 5): number {
    const { bids, asks } = this.top(n);
    let bq = 0;
    let aq = 0;
    for (const [, q] of bids) bq += Number(q);
    for (const [, q] of asks) aq += Number(q);
    const den = bq + aq;
    return den === 0 ? 0 : (bq - aq) / den;
  }

  /**
   * Microprice (paper, Strategy A):
   *   (P_bid·Q_ask + P_ask·Q_bid) / (Q_bid + Q_ask)
   */
  microprice(): number | undefined {
    const bid = this.bestBid;
    const ask = this.bestAsk;
    if (!bid || !ask) return undefined;
    const qb = Number(bid[1]);
    const qa = Number(ask[1]);
    const den = qb + qa;
    if (den === 0) return undefined;
    return (Number(bid[0]) * qa + Number(ask[0]) * qb) / den;
  }

  /** Build a normalised `book` market event from the top n levels. */
  toEvent(venue: 'binance' | 'okx', n = 20): MarketEvent {
    const { bids, asks } = this.top(n);
    return { kind: 'book', venue, symbol: this.symbol, seq: this.lastSeq, bids, asks };
  }

  clear(): void {
    this.bids = { levels: new Map(), prices: [] };
    this.asks = { levels: new Map(), prices: [] };
    this.lastSeq = 0;
    this.state = 'empty';
  }
}

function makeSide(levels: Level[], dir: 'asc' | 'desc', max: number): Side {
  const side: Side = { levels: new Map(), prices: [] };
  const byPrice = new Map<string, string>();
  for (const [p, q] of levels) {
    const k = norm(p);
    if (Number(q) > 0) byPrice.set(k, q);
    else byPrice.delete(k);
  }
  const sorted = [...byPrice.entries()].sort((a, b) => (dir === 'asc' ? cmpPrice(a[0], b[0]) : cmpPrice(b[0], a[0]))).slice(0, max);
  for (const [p, q] of sorted) {
    side.levels.set(p, q);
    side.prices.push(p);
  }
  return side;
}

function indexOf(sorted: string[], price: string, dir: 'asc' | 'desc'): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cmpPrice(sorted[mid]!, price);
    if (c === 0) return mid;
    // Descending (bids): smaller values live to the right.
    const goRight = dir === 'desc' ? c > 0 : c < 0;
    if (goRight) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function insertSorted(sorted: string[], price: string, dir: 'asc' | 'desc'): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const c = cmpPrice(sorted[mid]!, price);
    const before = dir === 'asc' ? c < 0 : c > 0;
    if (before) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, price);
}

function topOf(side: Side, i: number): Level | undefined {
  const p = side.prices[i];
  if (p === undefined) return undefined;
  return [p, side.levels.get(p)!];
}
