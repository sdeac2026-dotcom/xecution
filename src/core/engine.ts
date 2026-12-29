/**
 * ExecutionNode — the browser-native trading node (paper §2.1 pipeline).
 *
 *   market data gateway → book mirror / tickers → strategies → risk gate →
 *   OMS → venue   ·   reconciliation loop ·   dead-man's switch ·   kill
 *   switch ·   journal + metrics (cold path)
 *
 * The node owns the only reference to the (unlocked) adapter, so strategies
 * and the UI never see credentials. It is designed to run inside a Web
 * Worker: the UI receives throttled `NodeSnapshot`s and journal events.
 */
import type {
  AccountInfo,
  Balance,
  Candle,
  Instrument,
  Intent,
  JournalEvent,
  MarketEvent,
  NodePhase,
  Order,
  RiskLimits,
  Ticker,
} from './types';
import { DEFAULT_RISK_LIMITS } from './types';
import { OrderBook } from './book';
import { Journal } from './journal';
import { Metrics } from './metrics';
import { OMS, type OmsEvent } from './oms';
import { RateLimiter } from './ratelimit';
import { RiskGate, equityQuote } from './risk';
import { enforcePermissionPolicy, type ExchangeAdapter } from '../exchanges/types';
import type { KvStore } from '../platform/store';
import { createStrategy, type StrategyKind } from '../strategies';
import type { Strategy, StrategyContext } from '../strategies/types';

export interface StrategyRecord {
  kind: StrategyKind;
  params: Record<string, unknown>;
  state: unknown;
  running: boolean;
  haltedReason?: string;
}

export interface NodeSnapshot {
  phase: NodePhase;
  venue: string;
  unlocked: boolean;
  connected: boolean;
  clockOffsetMs: number;
  strategies: Array<{
    kind: string;
    running: boolean;
    haltedReason?: string;
    symbols: string[];
    status: Record<string, string | number>;
  }>;
  balances: Balance[];
  equity: string;
  dayStartEquity: string;
  dayPnl: string;
  dayPnlPct: string;
  prices: Record<string, string>;
  tickers: Record<string, { mid: string; bid: string; ask: string; ts: number }>;
  resting: Order[];
  recentFills: Array<{ time: number; symbol: string; side: string; price: string; qty: string; fee: string; feeAsset: string }>;
  risk: { halted: { reason: string; ts: number } | null; stats: { passed: number; rejected: number; byReason: Record<string, number> } };
  rateLimits: Record<'request' | 'order', { cancel: number; place: number }>;
  metrics: ReturnType<Metrics['snapshot']>;
  account?: AccountInfo;
  lastReconcile?: { at: number; ok: boolean; detail: string };
  instruments: Record<string, Instrument>;
  bookState: Record<string, string>;
  counters: { reconnects: number; deadMan: number; lastTickAt: number };
}

export interface NodeOptions {
  adapter: ExchangeAdapter;
  journal: Journal;
  kv: KvStore;
  now?: () => number;
  timers?: Partial<{ reconcileMs: number; strategyTimerMs: number; strategyTickMs: number; snapshotMs: number }>;
  /** Disconnect longer than this while running triggers the dead-man's switch. */
  deadManAfterMs?: number;
}

export class ExecutionNode {
  readonly adapter: ExchangeAdapter;
  readonly journal: Journal;
  private kv: KvStore;
  private now: () => number;
  private timers: Required<NonNullable<NodeOptions['timers']>>;
  private deadManAfterMs: number;

  phase: NodePhase = 'locked';
  instruments: Record<string, Instrument> = {};
  tickers: Record<string, Ticker> = {};
  books: Record<string, OrderBook> = {};
  balances: Balance[] = [];
  account: AccountInfo | undefined;
  strategies = new Map<string, Strategy<unknown>>();
  /** Strategy keys the user has switched on (distinct from the live `running` phase). */
  private enabled = new Set<string>();
  readonly risk: RiskGate;
  readonly oms: OMS;
  readonly metrics: Metrics;
  private recentFills: NodeSnapshot['recentFills'] = [];
  private lastReconcile: NodeSnapshot['lastReconcile'];
  private lastTickAt = 0;
  private lastStrategyTick = 0;
  private candles: Record<string, Candle[]> = {};
  private timerHandles: ReturnType<typeof setInterval>[] = [];
  private snapshotListeners: Array<(s: NodeSnapshot) => void> = [];
  private journalListeners: Array<(e: JournalEvent) => void> = [];
  private disconnectedSince: number | null = null;
  private deadManTrips = 0;
  private dayStartEquity = '0';
  private dayStartKey = '';
  private processing: Promise<void> = Promise.resolve();
  private omsUnsub?: () => void;

  constructor(o: NodeOptions) {
    this.adapter = o.adapter;
    this.journal = o.journal;
    this.kv = o.kv;
    this.now = o.now ?? (() => Date.now());
    this.timers = { reconcileMs: 10_000, strategyTimerMs: 60_000, strategyTickMs: 500, snapshotMs: 500, ...(o.timers ?? {}) };
    this.deadManAfterMs = o.deadManAfterMs ?? 15_000;
    this.risk = new RiskGate({ ...DEFAULT_RISK_LIMITS });
    this.oms = new OMS(
      {
        placeOrder: (req) => this.adapter.placeOrder(req),
        cancelOrder: (order) => this.adapter.cancelOrder(order),
        cancelAll: (symbol) => this.adapter.cancelAll(symbol),
        queryOrder: (order) => this.adapter.queryOrder(order),
        openOrders: (symbol) => this.adapter.openOrders(symbol),
      },
      { venue: this.adapter.venue, now: this.now },
    );
    this.metrics = new Metrics({ now: this.now });
    this.oms.onEvent((ev) => this.onOmsEvent(ev));
    this.adapter.onFill((exo) => {
      const order = exo.clientOrderId ? this.oms.orders.get(exo.clientOrderId) : undefined;
      if (order) {
        const fill = this.oms.applyExchangeOrder(order, exo);
        if (fill) fill.source = 'push';
      }
    });
    this.adapter.onConnection((state) => this.onConnection(state));
  }

  // ------------------------------------------------------------ lifecycle

  onSnapshot(fn: (s: NodeSnapshot) => void): () => void {
    this.snapshotListeners.push(fn);
    return () => {
      this.snapshotListeners = this.snapshotListeners.filter((l) => l !== fn);
    };
  }

  onJournal(fn: (e: JournalEvent) => void): () => void {
    this.journalListeners.push(fn);
    return () => {
      this.journalListeners = this.journalListeners.filter((l) => l !== fn);
    };
  }

  private async log(type: JournalEvent['type'], payload: unknown): Promise<void> {
    const ev = await this.journal.log(type, payload);
    for (const l of this.journalListeners) l(ev);
  }

  async probe(): Promise<ReturnType<ExchangeAdapter['probe']>> {
    return await this.adapter.probe();
  }

  /** Decrypt happens in the caller (worker); the node only sees the credentials it must verify. */
  async unlock(creds: Parameters<ExchangeAdapter['unlock']>[0], symbols: string[]): Promise<AccountInfo> {
    this.account = await this.adapter.unlock(creds);
    enforcePermissionPolicy(this.account, this.adapter.venue);
    this.balances = this.account.balances;
    // Strategies are restored first so their symbols get instrument metadata too.
    await this.loadStrategies();
    await this.ensureInstruments([...symbols, ...[...this.strategies.values()].flatMap((s) => s.symbols())]);
    await this.log('UNLOCK', { venue: this.adapter.venue, accountType: this.account.accountType, canTrade: this.account.canTrade, canWithdraw: this.account.canWithdraw });
    this.phase = 'ready';
    this.emit();
    return this.account;
  }

  lock(): void {
    void this.stop({ cancelAll: false, reason: 'node locked' });
    this.adapter.lock();
    this.account = undefined;
    this.phase = 'locked';
    void this.log('LOCK', { venue: this.adapter.venue });
    this.emit();
  }

  /** Begin trading: adopt any orders already resting on the venue, start timers. */
  async start(): Promise<void> {
    if (this.phase !== 'ready' && this.phase !== 'halted') throw new Error(`cannot start from ${this.phase}`);
    this.setDayStart();
    await this.refreshBalances();
    await this.adapter.watchMarket(Object.keys(this.instruments), (ev) => this.onMarketEvent(ev));
    const adopted = await this.oms.adoptOpenOrders().catch((err) => {
      void this.log('ERROR', { where: 'adoptOpenOrders', message: String(err) });
      return [] as Order[];
    });
    this.oms.startPolling(this.timers.reconcileMs);
    this.clearTimers();
    this.timerHandles.push(
      setInterval(() => void this.reconcile().catch((err) => this.logError('reconcile', err)), this.timers.reconcileMs),
      setInterval(() => void this.strategyTimer().catch((err) => this.logError('strategyTimer', err)), this.timers.strategyTimerMs),
      setInterval(() => this.emit(), this.timers.snapshotMs),
    );
    for (const [key, s] of this.strategies) if (this.enabled.has(key)) s.start();
    this.phase = 'running';
    await this.log('NODE_START', { venue: this.adapter.venue, adoptedOrders: adopted.length, strategies: [...this.strategies.values()].map((s) => s.kind) });
    this.emit();
  }

  /** Stop trading. Cancels resting orders by default (the safe choice). */
  async stop(opts: { cancelAll?: boolean; reason?: string } = {}): Promise<void> {
    const wasRunning = this.phase === 'running';
    for (const s of this.strategies.values()) if (this.phase === 'running') s.halt(opts.reason ?? 'node stopped');
    this.clearTimers();
    this.oms.stopPolling();
    if (opts.cancelAll !== false && wasRunning && this.oms.resting.length) {
      await this.safeCancelAll();
    }
    if (wasRunning) await this.log('NODE_STOP', { reason: opts.reason ?? 'user', cancelAll: opts.cancelAll !== false });
    if (this.phase === 'running' || this.phase === 'halted') this.phase = 'ready';
    await this.persistStrategies();
    this.emit();
  }

  /** Kill switch: trip risk, cancel everything, halt strategies. Manual resume required. */
  async halt(reason: string): Promise<void> {
    this.risk.trip(reason);
    for (const s of this.strategies.values()) s.halt(`node halted: ${reason}`);
    await this.safeCancelAll();
    this.phase = 'halted';
    await this.log('NODE_HALT', { reason });
    this.emit();
  }

  async resume(): Promise<void> {
    if (this.phase !== 'halted') return;
    this.risk.resume();
    for (const [key, s] of this.strategies) if (this.enabled.has(key)) {
      s.resume();
      s.start();
    }
    this.phase = 'running';
    await this.log('NODE_RESUME', {});
    this.emit();
  }

  private async safeCancelAll(): Promise<void> {
    try {
      const n = await this.oms.cancelAll();
      if (n) await this.log('ORDER_CANCEL', { orders: n, reason: 'cancel-all' });
    } catch (err) {
      await this.log('ERROR', { where: 'cancelAll', message: String(err) });
    }
  }

  private logError(where: string, err: unknown): Promise<void> {
    return this.log('ERROR', { where, message: err instanceof Error ? err.message : String(err) });
  }

  private clearTimers(): void {
    for (const t of this.timerHandles) clearInterval(t);
    this.timerHandles = [];
  }

  // ------------------------------------------------------------ strategies

  private isRunning(s: Strategy<unknown>): boolean {
    return s.status.phase === 'running';
  }

  addStrategy(kind: StrategyKind, params: Record<string, unknown>, id?: string): Strategy<unknown> {
    const s = createStrategy(kind, this.adapter.venue, params);
    const key = id ?? `${kind}:${JSON.stringify(params)}`.slice(0, 120);
    this.strategies.set(key, s);
    this.enabled.add(key);
    if (this.phase === 'running') s.start();
    void this.ensureInstruments(s.symbols()).then(() => this.emit());
    void this.persistStrategies();
    this.emit();
    return s;
  }

  /** Load metadata for any symbols we do not know yet. */
  async ensureInstruments(symbols: string[]): Promise<void> {
    const missing = [...new Set(symbols)].filter((s) => !this.instruments[s]);
    if (!missing.length) return;
    const insts = await this.adapter.loadInstruments(missing);
    for (const i of insts) this.instruments[i.symbol] = i;
    if (this.phase === 'running') await this.adapter.watchMarket(Object.keys(this.instruments), (ev) => this.onMarketEvent(ev));
  }

  async removeStrategy(key: string): Promise<void> {
    const s = this.strategies.get(key);
    if (!s) return;
    if (this.phase === 'running' && this.isRunning(s)) {
      const symbols = s.symbols();
      for (const o of this.oms.resting.filter((o) => o.strategyId === s.kind && symbols.includes(o.symbol))) await this.oms.cancel(o.clientOrderId).catch(() => undefined);
    }
    this.strategies.delete(key);
    this.enabled.delete(key);
    await this.persistStrategies();
    await this.log('STRATEGY_STOP', { kind: s.kind, key, reason: 'removed' });
    this.emit();
  }

  async setStrategyRunning(key: string, running: boolean): Promise<void> {
    const s = this.strategies.get(key);
    if (!s) return;
    if (running) {
      this.enabled.add(key);
      s.resume();
      if (this.phase === 'running') s.start();
      await this.log('STRATEGY_START', { kind: s.kind, key });
    } else {
      const symbols = s.symbols();
      for (const o of this.oms.resting.filter((o) => o.strategyId === s.kind && symbols.includes(o.symbol))) await this.oms.cancel(o.clientOrderId).catch(() => undefined);
      s.halt('paused by user');
      this.enabled.delete(key);
      await this.log('STRATEGY_STOP', { kind: s.kind, key, reason: 'paused' });
    }
    await this.persistStrategies();
    this.emit();
  }

  async updateStrategyParams(key: string, params: Record<string, unknown>): Promise<void> {
    const old = this.strategies.get(key);
    if (!old) return;
    old.reset();
    this.strategies.delete(key);
    this.addStrategy(old.kind as StrategyKind, { ...old.config.params, ...params }, key);
    await this.log('INFO', { message: `strategy ${old.kind} parameters updated`, params });
  }

  /** Persist strategy configs + state so a reload resumes where it left off. */
  async persistStrategies(): Promise<void> {
    const records: Record<string, StrategyRecord> = {};
    for (const [key, s] of this.strategies) records[key] = { kind: s.kind as StrategyKind, params: s.config.params, state: s.state, running: this.enabled.has(key), haltedReason: s.status.haltedReason };
    await this.kv.set('strategies', records);
  }

  private async loadStrategies(): Promise<void> {
    const records = (await this.kv.get<Record<string, StrategyRecord>>('strategies')) ?? {};
    this.strategies.clear();
    this.enabled.clear();
    for (const [key, r] of Object.entries(records)) {
      try {
        const s = createStrategy(r.kind, this.adapter.venue, r.params, r.state);
        if (r.running) this.enabled.add(key);
        else s.halt(r.haltedReason ?? 'paused');
        this.strategies.set(key, s);
      } catch (err) {
        await this.log('ERROR', { where: 'loadStrategies', key, message: String(err) });
      }
    }
    const limits = await this.kv.get<RiskLimits>('risk');
    if (limits) this.risk.setLimits(limits);
  }

  setRiskLimits(limits: Partial<RiskLimits>): void {
    this.risk.setLimits(limits);
    void this.kv.set('risk', this.risk.limits);
    this.emit();
  }

  // ------------------------------------------------------------ market data

  private onMarketEvent(ev: MarketEvent): void {
    const t0 = performance.now();
    this.lastTickAt = this.now();
    this.metrics.counters.wsMessages++;
    if (ev.kind === 'ticker') {
      this.tickers[ev.ticker.symbol] = ev.ticker;
      this.metrics.setMidProvider(() => undefined);
    } else if (ev.kind === 'book') {
      let book = this.books[ev.symbol];
      if (!book) {
        book = new OrderBook(ev.symbol, { maxLevels: 50 });
        this.books[ev.symbol] = book;
      }
      book.applyPartialSnapshot(ev.bids, ev.asks, ev.seq);
    } else if (ev.kind === 'candle') {
      const arr = (this.candles[ev.symbol] ??= []);
      const last = arr[arr.length - 1];
      if (last && last.t === ev.candle.t) arr[arr.length - 1] = ev.candle;
      else if (!last || ev.candle.t > last.t) arr.push(ev.candle);
    }
    // Strategies evaluate on ticks, throttled to the configured cadence.
    if (this.phase === 'running' && this.now() - this.lastStrategyTick >= this.timers.strategyTickMs) {
      this.lastStrategyTick = this.now();
      void this.runStrategies('onTick').catch((err) => this.logError('onTick', err));
    }
    this.metrics.recordTickLatency(performance.now() - t0);
  }

  private prices(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const inst of Object.values(this.instruments)) {
      const t = this.tickers[inst.symbol];
      if (t) out[inst.base] = t.mid;
      else {
        const c = this.candles[inst.symbol]?.at(-1);
        if (c) out[inst.base] = String(c.c);
      }
    }
    return out;
  }

  equity(): string {
    return equityQuote(this.balances, this.prices(), 'USDT');
  }

  private buildCtx(): StrategyContext {
    return {
      now: this.now(),
      venue: this.adapter.venue,
      instruments: this.instruments,
      tickers: this.tickers,
      books: this.books,
      candles: this.candles,
      balances: this.balances,
      resting: this.oms.resting,
      prices: this.prices(),
      quote: 'USDT',
      equityQuote: this.equity(),
    };
  }

  private async runStrategies(fn: 'onTick' | 'onTimer'): Promise<void> {
    // Serialise strategy passes so two ticks never double-place.
    const run = async () => {
      if (this.phase !== 'running') return;
      const ctx = this.buildCtx();
      for (const s of this.strategies.values()) {
        if (!this.isRunning(s)) continue;
        let intents: Intent[] = [];
        try {
          intents = fn === 'onTick' ? s.onTick(ctx) : s.onTimer(ctx);
        } catch (err) {
          await this.logError(`strategy ${s.kind} ${fn}`, err);
          continue;
        }
        for (const intent of intents) {
          await this.processIntent(intent);
          // Market orders change balances immediately; recognise the fill before the next intent (sells fund buys).
          if (intent.type === 'market') await this.oms.reconcile().catch(() => undefined);
        }
        if (s.state !== undefined) void this.persistStrategies();
      }
    };
    this.processing = this.processing.then(run, run);
    await this.processing;
  }

  private async processIntent(intent: Intent): Promise<void> {
    await this.log('INTENT', { ...intent });
    const inst = this.instruments[intent.symbol];
    if (!inst) {
      await this.log('RISK_REJECT', { reason: 'unknown_instrument', intent });
      return;
    }
    const baseBal = this.balances.find((b) => b.asset === inst.base);
    const quoteBal = this.balances.find((b) => b.asset === inst.quote);
    const px = this.tickers[intent.symbol]?.mid ?? this.prices()[inst.base];
    const equity = this.equity();
    const decision = this.risk.check(intent, {
      instrument: inst,
      mid: px,
      inventoryQuote: baseBal && px ? ((Number(baseBal.free) + Number(baseBal.locked)) * Number(px)).toString() : '0',
      equity,
      dayStartEquity: this.dayStartEquity,
      consecutiveRejects: 0,
      freeQuote: quoteBal?.free,
      freeBase: baseBal?.free,
      hasUnknownOrders: this.oms.unknown.length > 0,
      now: this.now(),
    });
    if (!decision.ok) {
      this.metrics.counters.riskRejects++;
      await this.log('RISK_REJECT', { reason: decision.reason, detail: decision.detail, intent });
      return;
    }
    const t0 = performance.now();
    const order = await this.oms.submit(intent);
    this.metrics.counters.ordersPlaced++;
    this.metrics.recordOrderLatency(performance.now() - t0);
    await this.log('ORDER_SUBMIT', { order: serialisable(order) });
  }

  // ------------------------------------------------------------ fills & orders

  private async onOmsEvent(ev: OmsEvent): Promise<void> {
    switch (ev.kind) {
      case 'ack':
        this.risk.noteVenueAck();
        await this.log('ORDER_ACK', { order: serialisable(ev.order) });
        break;
      case 'reject': {
        this.metrics.counters.ordersRejected++;
        this.risk.noteVenueReject(ev.order.error ?? 'rejected');
        await this.log('ORDER_REJECT', { order: serialisable(ev.order) });
        if (this.risk.halted) await this.halt(this.risk.haltReason ?? 'venue rejections');
        break;
      }
      case 'cancel':
        await this.log('ORDER_CANCEL', { order: serialisable(ev.order) });
        break;
      case 'fill': {
        const order = ev.order;
        const fill = ev.fill;
        this.metrics.addFill(fill, () => this.tickers[fill.symbol]?.mid);
        this.recentFills.unshift({ time: fill.time, symbol: fill.symbol, side: fill.side, price: fill.price, qty: fill.qty, fee: fill.fee, feeAsset: fill.feeAsset });
        this.recentFills = this.recentFills.slice(0, 50);
        await this.log('FILL', { fill, strategyId: order.strategyId, clientOrderId: order.clientOrderId });
        await this.refreshBalances();
        const s = [...this.strategies.values()].find((x) => x.kind === order.strategyId);
        if (s && this.isRunning(s)) {
          const ctx = this.buildCtx();
          let followUps: Intent[] = [];
          try {
            followUps = s.onFill(ctx, fill, order);
          } catch (err) {
            await this.logError(`strategy ${s.kind} onFill`, err);
          }
          for (const i of followUps) await this.processIntent(i);
          void this.persistStrategies();
        }
        // Rolling daily drawdown kill switch (paper §6).
        if (!this.risk.halted && this.risk.checkDrawdown(this.equity(), this.dayStartEquity)) {
          await this.halt(this.risk.haltReason ?? 'daily drawdown');
        }
        break;
      }
      case 'update':
        await this.log('ORDER_UPDATE', { order: serialisable(ev.order) });
        break;
      default:
        break;
    }
    this.emit();
  }

  // ------------------------------------------------------------ reconciliation

  async refreshBalances(): Promise<void> {
    try {
      this.balances = await this.adapter.balances();
      await this.log('BALANCE_SNAPSHOT', { balances: this.balances });
    } catch (err) {
      await this.logError('balances', err);
    }
  }

  /**
   * Paper §6 — API & balance reconciliation loop. Compare our view of resting
   * orders with the venue's and resolve every `unknown` order.
   */
  async reconcile(): Promise<void> {
    if (this.phase !== 'running' && this.phase !== 'halted') return;
    const { checked, unknowns } = await this.oms.reconcile().catch((err) => {
      void this.logError('oms.reconcile', err);
      return { checked: 0, unknowns: 0 };
    });
    let ok = true;
    let detail = `${checked} checked, ${unknowns} unknown`;
    try {
      const venueOpen = await this.adapter.openOrders();
      const known = new Set(this.oms.resting.map((o) => o.clientOrderId));
      const foreign = venueOpen.filter((o) => o.clientOrderId && !known.has(o.clientOrderId));
      if (foreign.length) {
        const adopted = await this.oms.adoptOpenOrders();
        detail += `, adopted ${adopted.length} foreign orders`;
        await this.log('INFO', { message: `adopted ${adopted.length} orders not placed by this session`, orders: adopted.map((o) => ({ symbol: o.symbol, side: o.side, price: o.price, qty: o.qty })) });
      }
      const ours = this.oms.resting.length;
      if (ours > venueOpen.length) {
        ok = false;
        this.metrics.counters.reconcileMismatches++;
        await this.log('RECONCILE_MISMATCH', { ours, venue: venueOpen.length });
      }
    } catch (err) {
      ok = false;
      detail += `, open orders unavailable: ${String(err)}`;
    }
    await this.refreshBalances();
    if (!this.risk.halted && this.risk.checkDrawdown(this.equity(), this.dayStartEquity)) {
      await this.halt(this.risk.haltReason ?? 'daily drawdown');
    }
    this.oms.prune();
    this.lastReconcile = { at: this.now(), ok, detail };
    if (ok) await this.log('RECONCILE_OK', { detail });
    this.emit();
  }

  private async strategyTimer(): Promise<void> {
    if (this.phase !== 'running') return;
    // Refresh daily candles for time-based strategies once per timer pass.
    const needed = new Set<string>();
    for (const s of this.strategies.values()) if (this.isRunning(s) && s.timeSensitive) for (const sym of s.symbols()) needed.add(sym);
    for (const symbol of needed) {
      try {
        this.candles[symbol] = await this.adapter.fetchCandles(symbol, '1d', 120);
      } catch (err) {
        await this.logError(`candles ${symbol}`, err);
      }
    }
    await this.runStrategies('onTimer');
  }

  private setDayStart(): void {
    const key = new Date(this.now()).toISOString().slice(0, 10);
    if (key !== this.dayStartKey) {
      this.dayStartKey = key;
      this.dayStartEquity = this.equity();
      void this.kv.set('dayStart', { key, equity: this.dayStartEquity });
    }
  }

  // ------------------------------------------------------------ dead man's switch

  private onConnection(state: 'open' | 'closed' | 'reconnected'): void {
    if (state === 'closed') {
      if (this.phase === 'running' && this.disconnectedSince === null) this.disconnectedSince = this.now();
      return;
    }
    if (state === 'reconnected') {
      this.metrics.counters.reconnects++;
      const downMs = this.disconnectedSince === null ? 0 : this.now() - this.disconnectedSince;
      this.disconnectedSince = null;
      if (this.phase === 'running' && downMs >= this.deadManAfterMs) {
        this.deadManTrips++;
        // Paper §3: after a silence longer than the threshold, cancel everything and halt quoting.
        void (async () => {
          await this.safeCancelAll();
          for (const s of this.strategies.values()) s.halt('dead-man: connection lost');
          await this.log('DEAD_MAN_SWITCH', { downMs });
          await this.persistStrategies();
          this.emit();
        })();
      } else {
        // Short blip: make sure nothing was missed.
        void this.reconcile().catch(() => undefined);
      }
    }
  }

  get connected(): boolean {
    return this.adapter.isConnected();
  }

  // ------------------------------------------------------------ snapshot

  emit(): void {
    const snap = this.snapshot();
    for (const l of this.snapshotListeners) l(snap);
  }

  snapshot(): NodeSnapshot {
    const equity = this.equity();
    const dayPnl = Number(equity) - Number(this.dayStartEquity);
    const bookState: Record<string, string> = {};
    for (const [s, b] of Object.entries(this.books)) bookState[s] = b.state;
    return {
      phase: this.phase,
      venue: this.adapter.venue,
      unlocked: this.adapter.unlocked,
      connected: this.connected,
      clockOffsetMs: this.adapter.clockOffsetMs,
      strategies: [...this.strategies.entries()].map(([key, s]) => ({
        kind: s.kind,
        running: this.isRunning(s),
        haltedReason: s.status.haltedReason,
        symbols: s.symbols(),
        status: { key, ...s.status.summary },
      })),
      balances: this.balances,
      equity,
      dayStartEquity: this.dayStartEquity,
      dayPnl: dayPnl.toFixed(6),
      dayPnlPct: Number(this.dayStartEquity) > 0 ? ((dayPnl / Number(this.dayStartEquity)) * 100).toFixed(3) : '0',
      prices: this.prices(),
      tickers: Object.fromEntries(Object.entries(this.tickers).map(([k, t]) => [k, { mid: t.mid, bid: t.bid, ask: t.ask, ts: t.ts }])),
      resting: this.oms.resting.map(serialisable),
      recentFills: this.recentFills,
      risk: { halted: this.risk.halted, stats: this.risk.stats },
      rateLimits: this.adapter.limiter.snapshot(),
      metrics: this.metrics.snapshot(),
      account: this.account,
      lastReconcile: this.lastReconcile,
      instruments: this.instruments,
      bookState,
      counters: { reconnects: this.metrics.counters.reconnects, deadMan: this.deadManTrips, lastTickAt: this.lastTickAt },
    };
  }

  async disconnect(): Promise<void> {
    this.clearTimers();
    this.oms.stopPolling();
    this.metrics.dispose();
    await this.adapter.disconnect();
  }
}

/** Shallow copy so snapshots cannot be mutated by later order updates. */
function serialisable(o: Order): Order {
  return { ...o, fees: o.fees.map((f) => ({ ...f })) };
}
