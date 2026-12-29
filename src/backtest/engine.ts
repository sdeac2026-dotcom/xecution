/**
 * Deterministic candle-based simulator (paper, Milestone 2).
 *
 * The exact strategy classes used live are replayed against historical
 * candles through the same `StrategyContext` they see in production. Costs
 * are modelled conservatively:
 *   - market orders fill one candle *after* the decision, at close ± slippage,
 *     paying the taker fee;
 *   - post-only limit orders fill only when a later candle trades *through*
 *     the price (no queue-position credit), paying the maker fee;
 *   - venue minimum order sizes are enforced through the risk gate.
 *
 * What it does not model: queue position, partial fills, intra-bar path
 * (OHLC only), funding, latency variance. Treat results as a sanity check
 * with a fee/slippage haircut, not as a forecast.
 */
import type { Balance, Candle, Fill, Instrument, Intent, Order, Ticker, VenueId } from '../core/types';
import type { OrderBook } from '../core/book';
import { RiskGate } from '../core/risk';
import { DEFAULT_RISK_LIMITS } from '../core/types';
import { floorToStep, formatStep, mul } from '../core/decimal';
import { createStrategy, type StrategyKind } from '../strategies';
import type { Strategy, StrategyContext } from '../strategies/types';
import { maxDrawdown, sharpe } from '../core/signals';

export interface BacktestOptions {
  venue: VenueId;
  strategyKind: StrategyKind;
  params: Record<string, unknown>;
  /** symbol → candles, oldest first, aligned in time across symbols. */
  candles: Record<string, Candle[]>;
  intervalMs: number;
  initialQuote: string;
  instruments: Record<string, Instrument>;
  /** Fee overrides (fractions). Default: the instrument's maker/taker fees. */
  makerFee?: string;
  takerFee?: string;
  /** Half-spread applied to market fills and used to build bid/ask (bps). */
  slippageBps?: number;
  /** Call `onTimer` every N bars (1 = every bar). */
  timerEveryBars?: number;
  /** Limit orders older than this many bars are cancelled (0 = never). */
  maxRestBars?: number;
  riskLimits?: Partial<typeof DEFAULT_RISK_LIMITS>;
}

export interface BacktestStats {
  totalReturn: number;
  cagr: number;
  maxDrawdown: number;
  sharpe: number;
  trades: number;
  fills: number;
  feesPaidQuote: number;
  feesPctOfInitial: number;
  /** Buy→sell completed cycles (grid/DCA). */
  cycles: number;
  days: number;
}

export interface BacktestFill {
  t: number;
  symbol: string;
  side: 'buy' | 'sell';
  price: number;
  qty: number;
  quoteQty: number;
  fee: number;
  feeAsset: string;
  reason: string;
}

export interface BacktestResult {
  venue: VenueId;
  strategyKind: StrategyKind;
  params: Record<string, unknown>;
  start: number;
  end: number;
  equityCurve: Array<{ t: number; equity: number }>;
  stats: BacktestStats;
  fills: BacktestFill[];
  riskRejects: number;
  /** Risk-gate rejections by reason (diagnostics). */
  rejectReasons: Record<string, number>;
}

interface RestingLimit {
  intent: Intent;
  placedBar: number;
  clientOrderId: string;
}

export function runBacktest(o: BacktestOptions): BacktestResult {
  const symbols = Object.keys(o.candles);
  const len = Math.min(...symbols.map((s) => o.candles[s]!.length));
  if (len < 2) throw new Error('not enough candles');
  const slip = (o.slippageBps ?? 5) / 10_000;
  const timerEvery = o.timerEveryBars ?? 1;
  const maxRest = o.maxRestBars ?? 0;
  const quote = Object.values(o.instruments)[0]?.quote ?? 'USDT';
  const strategy: Strategy<unknown> = createStrategy(o.strategyKind, o.venue, o.params);
  strategy.start();
  const risk = new RiskGate({ ...DEFAULT_RISK_LIMITS, maxOrderNotional: String(Number(o.initialQuote) * 5), maxInventoryQuote: String(Number(o.initialQuote) * 5), maxDailyDrawdownPct: '100', orderCooldownMs: 0, ...o.riskLimits });

  const balances = new Map<string, { free: number; locked: number }>();
  balances.set(quote, { free: Number(o.initialQuote), locked: 0 });
  const resting: RestingLimit[] = [];
  const fills: BacktestFill[] = [];
  const equityCurve: BacktestResult['equityCurve'] = [];
  let riskRejects = 0;
  let cycles = 0;
  const rejectReasons: Record<string, number> = {};

  const feeFor = (inst: Instrument, type: Intent['type']): number => (type === 'market' ? Number(o.takerFee ?? inst.takerFee) : Number(o.makerFee ?? inst.makerFee));

  const toBalances = (): Balance[] => [...balances.entries()].map(([asset, b]) => ({ asset, free: b.free.toString(), locked: b.locked.toString() }));
  const toOrders = (): Order[] =>
    resting.map((r) => ({ ...r.intent, clientOrderId: r.clientOrderId, status: 'open', filledQty: '0', filledQuote: '0', avgPrice: '0', fees: [], createdAt: 0, updatedAt: 0, attempts: 1 }));

  const equity = (closes: Record<string, number>): number => {
    let e = 0;
    for (const [asset, b] of balances) {
      const qty = b.free + b.locked;
      if (asset === quote) e += qty;
      else {
        const px = Object.values(o.instruments).find((i) => i.base === asset);
        const p = px ? closes[px.symbol] : undefined;
        if (p !== undefined) e += qty * p;
      }
    }
    return e;
  };

  const applyFill = (intent: Intent, price: number, feeRate: number, t: number): void => {
    const inst = o.instruments[intent.symbol];
    if (!inst) return;
    let qty = intent.type === 'market' && intent.side === 'buy' ? Number(intent.quoteQty) / price : Number(intent.qty);
    qty = Number(floorToStep(qty.toString(), inst.stepSize));
    if (qty <= 0) return;
    const quoteQty = qty * price;
    const fee = quoteQty * feeRate;
    const quoteBal = balances.get(quote) ?? { free: 0, locked: 0 };
    const baseBal = balances.get(inst.base) ?? { free: 0, locked: 0 };
    if (intent.side === 'buy') {
      // Fee charged in base for buys on most venues (Binance), quote on OKX; model the conservative one: fee in quote added on top.
      baseBal.free += qty;
      quoteBal.free -= quoteQty + fee;
    } else {
      baseBal.free -= qty;
      quoteBal.free += quoteQty - fee;
    }
    balances.set(quote, quoteBal);
    balances.set(inst.base, baseBal);
    const fill: Fill = { id: `${t}-${fills.length}`, venue: o.venue, symbol: intent.symbol, side: intent.side, price: price.toString(), qty: qty.toString(), quoteQty: quoteQty.toString(), fee: fee.toString(), feeAsset: quote, time: t, clientOrderId: `sim-${fills.length}`, source: 'poll' };
    fills.push({ t, symbol: intent.symbol, side: intent.side, price, qty, quoteQty, fee, feeAsset: quote, reason: intent.reason });
    const order = { ...intent, clientOrderId: fill.id!, status: 'filled', filledQty: fill.qty, filledQuote: fill.quoteQty, avgPrice: fill.price, fees: [], createdAt: t, updatedAt: t, attempts: 1 } as Order;
    if (intent.side === 'sell' && o.strategyKind !== 'momentum' && o.strategyKind !== 'rebalance') cycles++;
    // Let the strategy react (e.g. grid places the opposite side).
    const followUps = strategy.onFill(buildCtx(t, closesNow, barsNow), fill, order);
    for (const f of followUps) execute(f, t);
  };

  let closesNow: Record<string, number> = {};
  let barsNow = 0;

  const buildCtx = (now: number, closes: Record<string, number>, bar: number): StrategyContext => {
    const tickers: Record<string, Ticker> = {};
    for (const [s, c] of Object.entries(closes)) {
      tickers[s] = { symbol: s, bid: (c * (1 - slip)).toString(), bidQty: '1', ask: (c * (1 + slip)).toString(), askQty: '1', mid: c.toString(), ts: now };
    }
    const prices: Record<string, string> = {};
    for (const inst of Object.values(o.instruments)) if (closes[inst.symbol] !== undefined) prices[inst.base] = closes[inst.symbol]!.toString();
    const candlesNow: Record<string, Candle[]> = {};
    for (const s of symbols) candlesNow[s] = o.candles[s]!.slice(0, bar + 1);
    return {
      now,
      venue: o.venue,
      instruments: o.instruments,
      tickers,
      books: {} as Record<string, OrderBook>,
      candles: candlesNow,
      balances: toBalances(),
      resting: toOrders(),
      prices,
      quote,
      equityQuote: equity(closes).toString(),
    };
  };

  /** Risk-gate an intent then either fill it (market) or rest it (limit). */
  const execute = (intent: Intent, t: number): void => {
    const inst = o.instruments[intent.symbol];
    if (!inst) return;
    const ctx = buildCtx(t, closesNow, barsNow);
    const decision = risk.check(intent, { instrument: inst, mid: ctx.tickers[intent.symbol]?.mid, inventoryQuote: mul(ctx.prices[inst.base] ?? '0', String((balances.get(inst.base)?.free ?? 0) + (balances.get(inst.base)?.locked ?? 0))), equity: ctx.equityQuote, dayStartEquity: o.initialQuote, consecutiveRejects: 0, freeQuote: (balances.get(quote)?.free ?? 0).toString(), freeBase: (balances.get(inst.base)?.free ?? 0).toString(), now: t });
    if (!decision.ok) {
      riskRejects++;
      rejectReasons[decision.reason ?? 'unknown'] = (rejectReasons[decision.reason ?? 'unknown'] ?? 0) + 1;
      return;
    }
    if (intent.type === 'market') {
      const c = closesNow[intent.symbol]!;
      const px = intent.side === 'buy' ? c * (1 + slip) : c * (1 - slip);
      applyFill(intent, px, feeFor(inst, 'market'), t);
      return;
    }
    // Limit / post-only: reject if it would cross immediately (post-only semantics).
    const c = closesNow[intent.symbol]!;
    const px = Number(intent.price);
    if (intent.type === 'post_only' && ((intent.side === 'buy' && px >= c) || (intent.side === 'sell' && px <= c))) return;
    const dup = resting.find((r) => r.intent.symbol === intent.symbol && r.intent.side === intent.side && r.intent.price === intent.price);
    if (dup) return;
    resting.push({ intent: { ...intent, price: formatStep(intent.price!, inst.tickSize) }, placedBar: barsNow, clientOrderId: `sim-r${resting.length}` });
  };

  const periodReturns: number[] = [];
  let prevEquity = Number(o.initialQuote);

  for (let bar = 0; bar < len; bar++) {
    const t = o.candles[symbols[0]!]![bar]!.t + o.intervalMs; // decision at bar close
    const closes: Record<string, number> = {};
    for (const s of symbols) closes[s] = o.candles[s]![bar]!.c;
    closesNow = closes;
    barsNow = bar;

    // 1. Resting limit orders: did this candle trade through them?
    for (let i = resting.length - 1; i >= 0; i--) {
      const r = resting[i]!;
      const c = o.candles[r.intent.symbol]![bar]!;
      const px = Number(r.intent.price);
      const hit = r.intent.side === 'buy' ? c.l < px : c.h > px;
      if (hit) {
        resting.splice(i, 1);
        applyFill(r.intent, px, feeFor(o.instruments[r.intent.symbol]!, r.intent.type), c.t + o.intervalMs);
      } else if (maxRest && bar - r.placedBar > maxRest) {
        resting.splice(i, 1);
      }
    }

    // 2. Strategy decisions at the candle close.
    if (bar % timerEvery === 0 && bar > 0) {
      const ctx = buildCtx(t, closes, bar);
      for (const intent of strategy.onTimer(ctx)) execute(intent, t);
      for (const intent of strategy.onTick(ctx)) execute(intent, t);
    }

    // 3. Mark to market.
    const e = equity(closes);
    equityCurve.push({ t, equity: e });
    periodReturns.push(e / prevEquity - 1);
    prevEquity = e;
  }

  const final = equityCurve[equityCurve.length - 1]?.equity ?? Number(o.initialQuote);
  const days = (o.candles[symbols[0]!]![len - 1]!.t - o.candles[symbols[0]!]![0]!.t) / 86_400_000;
  const fees = fills.reduce((s, f) => s + f.fee, 0);
  const periodsPerDay = 86_400_000 / o.intervalMs;
  const dailyReturns: number[] = [];
  for (let i = periodReturns.length - 1; i >= 0; i -= Math.max(1, Math.round(periodsPerDay))) {
    const start = Math.max(0, i - Math.round(periodsPerDay) + 1);
    let acc = 1;
    for (let j = start; j <= i; j++) acc *= 1 + periodReturns[j]!;
    dailyReturns.push(acc - 1);
  }
  return {
    venue: o.venue,
    strategyKind: o.strategyKind,
    params: o.params,
    start: o.candles[symbols[0]!]![0]!.t,
    end: o.candles[symbols[0]!]![len - 1]!.t,
    equityCurve,
    fills,
    riskRejects,
    rejectReasons,
    stats: {
      totalReturn: final / Number(o.initialQuote) - 1,
      cagr: days > 0 ? Math.pow(final / Number(o.initialQuote), 365 / days) - 1 : 0,
      maxDrawdown: maxDrawdown(equityCurve.map((p) => p.equity)),
      sharpe: sharpe(dailyReturns, 365),
      trades: fills.length,
      fills: fills.length,
      feesPaidQuote: fees,
      feesPctOfInitial: fees / Number(o.initialQuote),
      cycles,
      days,
    },
  };
}

/** Buy-and-hold benchmark for the same window and cost model. */
export function buyAndHold(candles: Candle[], initialQuote: string, takerFee: string, slippageBps = 5): BacktestResult['equityCurve'] {
  const slip = slippageBps / 10_000;
  const qty = Number(initialQuote) / (candles[0]!.c * (1 + slip)) * (1 - Number(takerFee));
  return candles.map((c) => ({ t: c.t, equity: qty * c.c }));
}
