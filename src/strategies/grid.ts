/**
 * Geometric spot grid (fee-aware, min-notional-aware).
 *
 * Price levels are spaced geometrically between `lower` and `upper`. With
 * quote-only inventory the grid rests post-only buys at every level below the
 * mid; when a buy fills, a post-only sell is placed one level above it. When a
 * sell fills, the buy is re-placed. Each completed buy→sell cycle captures
 * `spacing − fees` on `quotePerLevel`.
 *
 * The strategy is idempotent: a level is only (re)quoted when no resting
 * order exists for it, and the OMS duplicate guard backs that up.
 */
import type { Fill, Intent, Order } from '../core/types';
import { floorToStep, formatStep, roundPrice, isZero, meetsMinNotional, mul, div } from '../core/decimal';
import type { Feasibility, Strategy, StrategyContext, StrategyStatus } from './types';
import { num, str } from './types';

export interface GridState {
  levels: Array<{ price: string; side: 'buy' | 'sell' | 'none'; orderClientIds: string[] }>;
  startedAt: number;
  cycles: number;
  grossProfitQuote: string;
}

export class GridStrategy implements Strategy<GridState> {
  readonly kind = 'grid';
  readonly title = 'Spot Grid';
  readonly description = 'Post-only buy low / sell high across geometric price levels. Profits from sideways movement.';
  readonly timeSensitive = false;
  readonly defaultParams = { symbol: 'BTCUSDT', rangePct: 12, levels: 4, capitalQuote: '20' };
  readonly schema = [
    { key: 'symbol', label: 'Symbol', type: 'text' as const },
    { key: 'rangePct', label: 'Range (± %)', type: 'number' as const, step: 1, min: 1, max: 50, help: 'Grid spans mid × (1 − x%) … mid × (1 + x%)' },
    { key: 'levels', label: 'Levels', type: 'number' as const, step: 1, min: 2, max: 50, help: 'More levels = smaller trades. The venue minimum order size caps this.' },
    { key: 'capitalQuote', label: 'Capital (USDT)', type: 'money' as const, step: 1, min: 1 },
  ];

  config;
  state: GridState = { levels: [], startedAt: 0, cycles: 0, grossProfitQuote: '0' };
  status: StrategyStatus = { phase: 'idle', summary: {} };

  constructor(config: { venue: 'binance' | 'okx'; params: Record<string, unknown> }) {
    this.config = { ...config, params: { ...this.defaultParams, ...config.params } };
  }

  symbols(): string[] {
    return [str(this.config, 'symbol', 'BTCUSDT')];
  }

  loadState(s: GridState): void {
    this.state = s;
  }

  reset(): void {
    this.state = { levels: [], startedAt: 0, cycles: 0, grossProfitQuote: '0' };
  }

  start(): void {
    if (this.status.phase === 'running') return;
    this.status = { phase: 'running', summary: {} };
    this.state.startedAt = this.state.startedAt || Date.now();
  }

  halt(reason: string): void {
    this.status = { phase: 'halted', haltedReason: reason, summary: this.status.summary };
  }

  resume(): void {
    this.status = { phase: 'running', summary: this.status.summary };
  }

  get symbol(): string {
    return str(this.config, 'symbol', 'BTCUSDT');
  }

  get quotePerLevel(): string {
    return div(str(this.config, 'capitalQuote', '20'), String(this.levelCount()));
  }

  /** Legitimate distance of resting levels from mid: the range plus a buffer. */
  bandBps(): number {
    return Math.round(num(this.config, 'rangePct', 12) * 100 + 500);
  }

  levelCount(): number {
    return Math.max(2, Math.floor(num(this.config, 'levels', 4)));
  }

  /** Geometric level prices, ascending. Anchored on the mid at start time. */
  computeLevels(mid: string, lowerOverride?: string, upperOverride?: string): string[] {
    const range = Math.max(0.1, num(this.config, 'rangePct', 12)) / 100;
    const lower = lowerOverride ?? mul(mid, String(1 - range));
    const upper = upperOverride ?? mul(mid, String(1 + range));
    const n = this.levelCount();
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const p = Number(lower) * Math.pow(Number(upper) / Number(lower), i / (n - 1));
      out.push(p.toString());
    }
    return out;
  }

  initialise(ctx: StrategyContext): void {
    const t = ctx.tickers[this.symbol];
    const inst = ctx.instruments[this.symbol];
    if (!t || !inst) return;
    const prices = this.computeLevels(t.mid);
    // Pre-existing base inventory lets us quote sells immediately too.
    const baseHeld = Number(this.baseHeld(ctx));
    const perLevelBase = Number(this.quotePerLevel) / Number(t.mid);
    this.state.levels = prices.map((raw) => {
      const price = roundPrice(raw, inst.tickSize, 'nearest');
      const side = Number(price) < Number(t.mid) ? 'buy' : baseHeld >= perLevelBase * 0.5 ? 'sell' : 'none';
      return { price, side, orderClientIds: [] };
    });
  }

  private baseHeld(ctx: StrategyContext): string {
    const inst = ctx.instruments[this.symbol];
    const b = ctx.balances.find((x) => x.asset === inst?.base);
    return b ? (Number(b.free) + Number(b.locked)).toString() : '0';
  }

  private restingAt(ctx: StrategyContext, price: string, side: 'buy' | 'sell'): Order | undefined {
    return ctx.resting.find((o) => o.strategyId === this.kind && o.symbol === this.symbol && o.side === side && o.price === price);
  }

  onTick(ctx: StrategyContext): Intent[] {
    if (this.status.phase !== 'running') return [];
    if (!this.state.levels.length) this.initialise(ctx);
    const inst = ctx.instruments[this.symbol];
    const t = ctx.tickers[this.symbol];
    if (!inst || !t) return [];
    const intents: Intent[] = [];
    for (const level of this.state.levels) {
      if (level.side === 'none') continue;
      if (this.restingAt(ctx, level.price, level.side)) continue;
      const i = this.intentFor(ctx, level.price, level.side);
      if (i) intents.push(i);
    }
    return intents;
  }

  /** Order for a level: buys spend quotePerLevel, sells return the base bought one level below. */
  intentFor(ctx: StrategyContext, price: string, side: 'buy' | 'sell'): Intent | null {
    const inst = ctx.instruments[this.symbol];
    if (!inst) return null;
    if (side === 'buy') {
      let qty = floorToStep(div(this.quotePerLevel, price), inst.stepSize);
      if (!meetsMinNotional(price, qty, inst.minNotional)) {
        qty = floorToStep(div(mul(inst.minNotional, '1.02'), price), inst.stepSize);
      }
      if (isZero(qty) || !meetsMinNotional(price, qty, inst.minNotional)) return null;
      return { strategyId: this.kind, venue: ctx.venue, symbol: this.symbol, side: 'buy', type: 'post_only', price: formatStep(price, inst.tickSize), qty, priceBandBps: this.bandBps(), reason: `grid buy @ ${price}` };
    }
    // Sell: the base quantity that a buy one level below would acquire.
    const idx = this.state.levels.findIndex((l) => l.price === price);
    const below = this.state.levels[idx - 1];
    const buyPrice = below?.price ?? mul(price, '0.99');
    let qty = floorToStep(div(this.quotePerLevel, buyPrice), inst.stepSize);
    const held = Number(this.baseHeld(ctx));
    // Only sell what is actually held and not already committed to resting sells.
    const committed = ctx.resting.filter((o) => o.strategyId === this.kind && o.symbol === this.symbol && o.side === 'sell').reduce((s, o) => s + Number(o.qty ?? 0), 0);
    const available = Math.max(0, held - committed);
    if (Number(qty) > available) qty = floorToStep(String(available), inst.stepSize);
    if (isZero(qty) || !meetsMinNotional(price, qty, inst.minNotional)) return null;
    return { strategyId: this.kind, venue: ctx.venue, symbol: this.symbol, side: 'sell', type: 'post_only', price: formatStep(price, inst.tickSize), qty, reduceOnly: true, priceBandBps: this.bandBps(), reason: `grid sell @ ${price}` };
  }

  onTimer(): Intent[] {
    return [];
  }

  onFill(ctx: StrategyContext, fill: Fill, _order: Order): Intent[] {
    if (this.status.phase !== 'running') return [];
    const idx = this.state.levels.findIndex((l) => l.price === fill.price || (Number(l.price) === Number(fill.price)));
    const inst = ctx.instruments[this.symbol];
    if (!inst) return [];
    const intents: Intent[] = [];
    const here = this.state.levels[idx] ?? this.state.levels[0];
    if (!here) return intents;
    if (fill.side === 'buy') {
      // Place the sell one level up; this level waits until the sell completes.
      const up = this.state.levels[idx + 1] ?? here;
      up.side = 'sell';
      here.side = up === here ? 'sell' : 'none';
      const i = this.intentFor(ctx, up.price, 'sell');
      if (i) intents.push(i);
    } else {
      // A sell completed a cycle: re-arm the buy below.
      const down = this.state.levels[idx - 1] ?? here;
      down.side = 'buy';
      here.side = down === here ? 'buy' : 'none';
      this.state.cycles++;
      this.state.grossProfitQuote = (Number(this.state.grossProfitQuote) + Number(fill.quoteQty) - Number(this.quotePerLevel)).toFixed(8);
      const i = this.intentFor(ctx, down.price, 'buy');
      if (i) intents.push(i);
    }
    this.status.summary = { cycles: this.state.cycles, grossProfitQuote: this.state.grossProfitQuote, levels: this.state.levels.length };
    return intents;
  }

  onOrderUpdate(): Intent[] {
    // Cancelled/expired levels keep their side; `onTick` re-quotes them when no order rests there.
    return [];
  }

  feasibility(ctx: StrategyContext): Feasibility {
    const issues: Feasibility['issues'] = [];
    const inst = ctx.instruments[this.symbol];
    const t = ctx.tickers[this.symbol];
    let suggested: Record<string, unknown> | undefined;
    let ok = true;
    if (!inst || !t) {
      return { ok: false, issues: [{ level: 'error', message: 'Instrument or price unavailable' }] };
    }
    const levels = this.levelCount();
    const capital = num(this.config, 'capitalQuote', 20);
    const perLevel = capital / levels;
    const minN = Number(inst.minNotional);
    if (minN > 0 && perLevel < minN) {
      const maxLevels = Math.max(1, Math.floor(capital / (minN * 1.02)));
      if (maxLevels < 2) {
        ok = false;
        issues.push({ level: 'error', message: `${inst.venue} requires ≥ ${minN} ${inst.quote} per order. Capital ${capital} cannot fund 2 levels.` });
      } else {
        issues.push({ level: 'warn', message: `${levels} levels × ${perLevel.toFixed(2)} ${inst.quote} is below the ${minN} ${inst.quote} venue minimum. Using ${maxLevels} levels.` });
        suggested = { levels: maxLevels };
      }
    } else if (minN > 0 && perLevel < minN * 1.5) {
      issues.push({ level: 'info', message: `Each level (${perLevel.toFixed(2)} ${inst.quote}) is close to the ${minN} ${inst.quote} minimum; fees will be a large share of each cycle.` });
    }
    const freeQuote = Number(ctx.balances.find((b) => b.asset === inst.quote)?.free ?? 0);
    if (freeQuote > 0 && freeQuote < capital) {
      issues.push({ level: 'warn', message: `Free ${inst.quote} (${freeQuote.toFixed(2)}) is less than configured capital (${capital}). Levels will be quoted as balances allow.` });
    }
    const fee = Number(inst.makerFee);
    const spacing = Number(this.computeLevels(t.mid)[1]) / Number(this.computeLevels(t.mid)[0]!) - 1;
    if (fee > 0 && spacing < fee * 2.5) {
      issues.push({ level: 'warn', message: `Level spacing (${(spacing * 100).toFixed(2)} %) barely exceeds round-trip fees (${(fee * 200).toFixed(2)} %). Widen the range or reduce levels.` });
    }
    if (ok) issues.unshift({ level: 'info', message: `Each cycle earns ≈ ${(spacing * 100).toFixed(2)} % − fees on ${perLevel.toFixed(2)} ${inst.quote}.` });
    return { ok, issues, suggested };
  }
}
