/**
 * Observability (paper §8): latency percentiles, fill markouts, fee drag and
 * operational exception counters. Pure bookkeeping; no decisions depend on it.
 */
import type { Fill, MetricsSnapshot, Side } from './types';

export interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
  n: number;
}

const HORIZONS = { '100ms': 100, '1s': 1000, '10s': 10_000 } as const;
export type Horizon = keyof typeof HORIZONS;

interface PendingMarkout {
  price: string;
  side: Side;
  at: number;
  remaining: Set<Horizon>;
  mid?: () => string | undefined;
}

export class Metrics {
  private orderLat: number[] = [];
  private tickLat: number[] = [];
  private markouts: Record<Horizon, number[]> = { '100ms': [], '1s': [], '10s': [] };
  private fees: Record<string, number> = {};
  private pending = new Set<PendingMarkout>();
  counters: MetricsSnapshot['counters'] = {
    ordersPlaced: 0,
    ordersRejected: 0,
    riskRejects: 0,
    fills: 0,
    reconcileMismatches: 0,
    reconnects: 0,
    rateLimitHits: 0,
    wsMessages: 0,
  };
  private timers: ReturnType<typeof setTimeout>[] = [];
  private midProvider: (() => string | undefined) | undefined;
  private now: () => number;

  constructor(opts: { mid?: () => string | undefined; now?: () => number } = {}) {
    this.midProvider = opts.mid;
    this.now = opts.now ?? (() => Date.now());
  }

  setMidProvider(fn: () => string | undefined): void {
    this.midProvider = fn;
  }

  recordOrderLatency(ms: number): void {
    this.push(this.orderLat, ms);
  }

  recordTickLatency(ms: number): void {
    this.push(this.tickLat, ms);
  }

  private push(arr: number[], v: number): void {
    arr.push(v);
    if (arr.length > 5000) arr.splice(0, arr.length - 5000);
  }

  addFee(asset: string, amount: string): void {
    if (!asset) return;
    const a = Number(amount);
    if (!Number.isFinite(a)) return;
    this.fees[asset] = (this.fees[asset] ?? 0) + a;
  }

  /**
   * Schedule markout samples for a fill. Markout is the signed mid-price move
   * after the fill, from the filler's point of view: positive means the market
   * moved in our favour (we bought cheap / sold rich).
   */
  addFill(fill: Fill, mid?: () => string | undefined): void {
    this.counters.fills++;
    this.addFee(fill.feeAsset, fill.fee);
    const pm: PendingMarkout = { price: fill.price, side: fill.side, at: this.now(), remaining: new Set(Object.keys(HORIZONS) as Horizon[]), mid: mid ?? this.midProvider };
    this.pending.add(pm);
    for (const [h, ms] of Object.entries(HORIZONS) as [Horizon, number][]) {
      const t = setTimeout(() => this.sample(pm, h), ms);
      this.timers.push(t);
    }
  }

  private sample(pm: PendingMarkout, h: Horizon): void {
    const mid = pm.mid?.();
    pm.remaining.delete(h);
    if (mid === undefined || Number(pm.price) === 0) return;
    const move = Number(mid) / Number(pm.price) - 1;
    this.markouts[h].push(pm.side === 'buy' ? move : -move);
    if (pm.remaining.size === 0) this.pending.delete(pm);
  }

  snapshot(): MetricsSnapshot {
    return {
      orderLatency: pct(this.orderLat, 3),
      tickLatency: pct(this.tickLat, 2),
      markout: {
        '100ms': avg(this.markouts['100ms']),
        '1s': avg(this.markouts['1s']),
        '10s': avg(this.markouts['10s']),
        n: this.markouts['10s'].length || this.markouts['1s'].length || this.markouts['100ms'].length,
      },
      fees: Object.fromEntries(Object.entries(this.fees).map(([k, v]) => [k, v.toString()])),
      counters: { ...this.counters },
    };
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}

function pct(arr: number[], min: number): Percentiles {
  if (arr.length < min) return { p50: 0, p95: 0, p99: 0, n: arr.length };
  const s = [...arr].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), n: s.length };
}

function avg(arr: number[]): number | undefined {
  if (!arr.length) return undefined;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}
