/**
 * Recurring buy with take-profit ("buy regularly, sell into strength").
 *
 * Every `everyMs` the strategy market-buys `quoteQty` of the asset and books
 * the fill as a lot. A lot is sold (market) when the mid reaches
 * `entry × (1 + takeProfitPct)` *after fees*, i.e. the net profit is
 * guaranteed positive at the moment of the decision. Lots smaller than the
 * venue minimum are merged until they can be sold.
 */
import type { Fill, Intent, Order } from '../core/types';
import { floorToStep, isZero, meetsMinNotional, mul, gte, gt } from '../core/decimal';
import type { Feasibility, Strategy, StrategyContext, StrategyStatus } from './types';
import { num, str, free, hold } from './types';

export interface Lot {
  qty: string;
  /** All-in cost per unit including buy fee (in quote). */
  costPrice: string;
  time: number;
}

export interface DcaState {
  lots: Lot[];
  lastBuyAt: number;
  buys: number;
  sells: number;
  realizedPnlQuote: string;
}

export class DcaStrategy implements Strategy<DcaState> {
  readonly kind = 'dca';
  readonly title = 'Recurring Buy + Take-Profit';
  readonly description = 'Buy a fixed amount on a schedule; sell each lot once it is in profit after fees.';
  readonly timeSensitive = true;
  readonly defaultParams = { symbol: 'BTCUSDT', quoteQty: '2', everyHours: 24, takeProfitPct: 3, maxLots: 5 };
  readonly schema = [
    { key: 'symbol', label: 'Symbol', type: 'text' as const },
    { key: 'quoteQty', label: 'Buy size (USDT)', type: 'money' as const, step: 0.5, min: 0.5 },
    { key: 'maxLots', label: 'Max open lots', type: 'number' as const, step: 1, min: 1, help: 'Buys pause while this many lots are waiting for their take-profit.' },
    { key: 'everyHours', label: 'Every (hours)', type: 'number' as const, step: 1, min: 1 },
    { key: 'takeProfitPct', label: 'Take-profit (%)', type: 'percent' as const, step: 0.5, min: 0.5 },
  ];
  config;
  state: DcaState = { lots: [], lastBuyAt: 0, buys: 0, sells: 0, realizedPnlQuote: '0' };
  status: StrategyStatus = { phase: 'idle', summary: {} };

  constructor(config: { venue: 'binance' | 'okx'; params: Record<string, unknown> }) {
    this.config = { ...config, params: { ...this.defaultParams, ...config.params } };
  }

  symbols(): string[] {
    return [str(this.config, 'symbol', 'BTCUSDT')];
  }
  get symbol(): string {
    return str(this.config, 'symbol', 'BTCUSDT');
  }
  loadState(s: DcaState): void {
    this.state = s;
  }
  reset(): void {
    this.state = { lots: [], lastBuyAt: 0, buys: 0, sells: 0, realizedPnlQuote: '0' };
  }
  start(): void {
    if (this.status.phase === 'running') return;
    this.status = { phase: 'running', summary: {} };
  }
  halt(reason: string): void {
    this.status = { phase: 'halted', haltedReason: reason, summary: this.status.summary };
  }
  resume(): void {
    this.status = { phase: 'running', summary: this.status.summary };
  }

  onTick(ctx: StrategyContext): Intent[] {
    if (this.status.phase !== 'running') return [];
    return this.takeProfits(ctx);
  }

  onTimer(ctx: StrategyContext): Intent[] {
    if (this.status.phase !== 'running') return [];
    const intents: Intent[] = [];
    const every = num(this.config, 'everyHours', 24) * 3_600_000;
    if (ctx.now - this.state.lastBuyAt >= every) {
      const inst = ctx.instruments[this.symbol];
      const quote = inst?.quote ?? 'USDT';
      const size = str(this.config, 'quoteQty', '5');
      const maxLots = num(this.config, 'maxLots', 5);
      if (gt(size, '0') && gte(free(ctx, quote), size) && this.state.lots.length < maxLots) {
        intents.push({ strategyId: this.kind, venue: ctx.venue, symbol: this.symbol, side: 'buy', type: 'market', quoteQty: size, reason: `scheduled buy ${size} ${quote}` });
        this.state.lastBuyAt = ctx.now;
      }
    }
    return intents;
  }

  /** Lots whose exit target has been reached (checked on every tick). */
  private takeProfits(ctx: StrategyContext): Intent[] {
    const inst = ctx.instruments[this.symbol];
    const t = ctx.tickers[this.symbol];
    if (!inst || !t) return [];
    const tp = num(this.config, 'takeProfitPct', 3) / 100;
    const intents: Intent[] = [];
    // Sell the most profitable lots first; merge neighbours when too small.
    const candidates = this.state.lots
      .map((lot, i) => ({ lot, i, target: Number(lot.costPrice) * (1 + tp) }))
      .filter((c) => Number(t.mid) >= c.target)
      .sort((a, b) => b.target - a.target);
    if (!candidates.length) return [];
    let qty = '0';
    let cost = 0;
    const used: number[] = [];
    for (const c of candidates) {
      qty = (Number(qty) + Number(c.lot.qty)).toString();
      cost += Number(c.lot.qty) * Number(c.lot.costPrice);
      used.push(c.i);
      if (meetsMinNotional(t.mid, floorToStep(qty, inst.stepSize), inst.minNotional)) break;
    }
    const sellQty = floorToStep(qty, inst.stepSize);
    if (isZero(sellQty) || !meetsMinNotional(t.mid, sellQty, inst.minNotional)) return [];
    // Remove sold lots (proportionally when the step rounding trimmed a little).
    const remaining = Number(qty) - Number(sellQty);
    for (const i of used.sort((a, b) => b - a)) this.state.lots.splice(i, 1);
    if (remaining > 0) this.state.lots.push({ qty: remaining.toString(), costPrice: (cost / Number(qty)).toString(), time: ctx.now });
    const proceeds = Number(mul(t.mid, sellQty));
    this.state.realizedPnlQuote = (Number(this.state.realizedPnlQuote) + proceeds - (cost / Number(qty)) * Number(sellQty)).toFixed(8);
    this.state.sells++;
    this.status.summary = { ...this.status.summary, sells: this.state.sells, realizedPnlQuote: this.state.realizedPnlQuote, lots: this.state.lots.length };
    intents.push({ strategyId: this.kind, venue: ctx.venue, symbol: this.symbol, side: 'sell', type: 'market', qty: sellQty, reduceOnly: true, reason: `take-profit ${this.state.lots.length ? 'merged lots' : 'lot'} @ ${t.mid}` });
    return intents;
  }

  onFill(ctx: StrategyContext, fill: Fill, order: Order): Intent[] {
    if (fill.side !== 'buy') return [];
    const inst = ctx.instruments[this.symbol];
    if (!inst) return [];
    // All-in cost: quote spent, plus the fee if it was charged in quote; if the fee was taken in base, the received qty is lower.
    const feeQuote = fill.feeAsset === inst.quote ? Number(fill.fee) : 0;
    const qty = fill.qty;
    const unit = Number(fill.quoteQty) / Number(qty) + feeQuote / Number(qty);
    this.state.lots.push({ qty, costPrice: unit.toString(), time: fill.time });
    this.state.buys++;
    this.status.summary = { ...this.status.summary, buys: this.state.buys, lots: this.state.lots.length, avgCost: (this.state.lots.reduce((s, l) => s + Number(l.costPrice) * Number(l.qty), 0) / Math.max(1e-12, this.state.lots.reduce((s, l) => s + Number(l.qty), 0))).toString() };
    void order;
    return this.takeProfits(ctx);
  }

  feasibility(ctx: StrategyContext): Feasibility {
    const issues: Feasibility['issues'] = [];
    const inst = ctx.instruments[this.symbol];
    if (!inst) return { ok: false, issues: [{ level: 'error', message: 'Instrument unavailable' }] };
    const size = Number(str(this.config, 'quoteQty', '5'));
    let ok = true;
    if (Number(inst.minNotional) > 0 && size < Number(inst.minNotional)) {
      ok = false;
      issues.push({ level: 'error', message: `Buy size ${size} ${inst.quote} is below ${inst.venue}'s ${inst.minNotional} ${inst.quote} minimum.` });
    }
    const taker = Number(inst.takerFee);
    const tp = num(this.config, 'takeProfitPct', 3) / 100;
    const roundTrip = 2 * taker;
    if (tp <= roundTrip) {
      ok = false;
      issues.push({ level: 'error', message: `Take-profit ${(tp * 100).toFixed(2)} % does not cover round-trip taker fees (${(roundTrip * 100).toFixed(2)} %).` });
    } else {
      issues.push({ level: 'info', message: `Net profit per exit ≈ ${((tp - roundTrip) * 100).toFixed(2)} % on ${size} ${inst.quote} = ${((tp - roundTrip) * size).toFixed(3)} ${inst.quote} before slippage.` });
    }
    const held = Number(hold(ctx, inst.base));
    if (held > 0) issues.push({ level: 'info', message: `Existing ${inst.base} balance (${held}) is not tracked as lots; only new buys are sold.` });
    return { ok, issues };
  }
}
