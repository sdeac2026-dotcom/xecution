import { useEffect, useMemo, useState } from 'react';
import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card, Field, Pill, Stat, Table, fmt, fmtPct } from '../components';
import { createStrategy, defaultParamsFor, STRATEGY_KINDS, strategyMeta } from '../../strategies';
import type { Feasibility, StrategyContext } from '../../strategies/types';
import type { VenueId } from '../../core/types';
import type { StrategyKind } from '../../strategies';
import type { OrderBook } from '../../core/book';

interface Calibration {
  venue: string;
  strategy: string;
  generatedAt: string;
  verdict: string;
  recommendedParams: Record<string, unknown> | null;
  window: { from: string; split: string; to: string; bars: number };
  outOfSample: { totalReturn: number; sharpe: number; maxDrawdown: number; trades: number; feesPaid: number; stressedReturn: number } | null;
  benchmark: { buyAndHoldOosReturn: number };
  candidates: Array<{ params: Record<string, unknown>; recommended: boolean; reasons: string[]; oos: { totalReturn: number; sharpe: number; maxDrawdown: number; trades: number } }>;
}

function ctxFromSnapshot(node: NodeState, venue: VenueId): StrategyContext {
  const s = node.snapshot;
  const books: Record<string, OrderBook> = {};
  return {
    now: Date.now(),
    venue,
    instruments: s?.instruments ?? {},
    tickers: s?.tickers as unknown as Record<string, import('../../core/types').Ticker> ?? {},
    books,
    candles: {},
    balances: s?.balances ?? [],
    resting: s?.resting ?? [],
    prices: s?.prices ?? {},
    quote: 'USDT',
    equityQuote: s?.equity ?? '0',
  };
}

export function Strategies({ node, run, venue }: { node: NodeState; run: RunFn; venue: VenueId }) {
  const s = node.snapshot;
  const [kind, setKind] = useState<StrategyKind>('dca');
  const [params, setParams] = useState<Record<string, unknown>>(defaultParamsFor('dca', venue));
  const [calibration, setCalibration] = useState<Record<string, Calibration | 'none'>>({});
  const [reality, setReality] = useState({ capital: '20', tradesPerMonth: '8' });

  useEffect(() => {
    setParams(defaultParamsFor(kind, venue));
  }, [kind, venue]);
  useEffect(() => {
    for (const k of STRATEGY_KINDS) {
      if (calibration[k]) continue;
      api
        .loadCalibration(node.call, venue, k)
        .then((c) => setCalibration((m) => ({ ...m, [k]: c as Calibration })))
        .catch(() => setCalibration((m) => ({ ...m, [k]: 'none' })));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venue]);

  const meta = strategyMeta(kind, venue);
  const feasibility = useMemo<Feasibility | null>(() => {
    if (!s?.instruments || !Object.keys(s.instruments).length) return null;
    try {
      return createStrategy(kind, venue, params).feasibility(ctxFromSnapshot(node, venue));
    } catch (err) {
      return { ok: false, issues: [{ level: 'error', message: err instanceof Error ? err.message : String(err) }] };
    }
  }, [kind, venue, params, s?.instruments, s?.balances, s?.equity, node]);

  const applySuggested = () => {
    if (feasibility?.suggested) setParams((p) => ({ ...p, ...feasibility.suggested }));
  };
  const cal = calibration[kind];
  const applyCalibrated = () => {
    if (cal && cal !== 'none' && cal.recommendedParams) setParams((p) => ({ ...p, ...cal.recommendedParams }));
  };

  const instrumentOptions = useMemo(() => Object.values(s?.instruments ?? {}).map((i) => ({ value: i.symbol, label: `${i.symbol} (min ${i.minNotional} ${i.quote})` })), [s?.instruments]);
  const schema = instrumentOptions.length ? meta.schema.map((f) => (f.type === 'text' && f.key === 'symbol' ? { ...f, type: 'select' as const, options: instrumentOptions } : f)) : meta.schema;

  const addStrategy = async () => {
    await api.addStrategy(node.call, kind, params);
    if (s?.phase === 'running') await api.start(node.call).catch(() => undefined);
  };

  const taker = Number(Object.values(s?.instruments ?? {})[0]?.takerFee ?? 0.001);
  const cap = Number(reality.capital) || 0;
  const perMonth = Number(reality.tradesPerMonth) || 0;
  const feePerMonth = cap * taker * perMonth;
  const breakEven = taker * 2 * 100;

  return (
    <div className="grid">
      <Card
        title="Configured strategies"
       
        right={
          <span className="muted small">
            {s?.phase === 'running' ? 'Node running — toggles take effect immediately.' : 'Node is not running. Start it from the Dashboard to begin trading.'}
          </span>
        }
      >
        <Table
          rows={s?.strategies.map((st) => ({ ...st, key: String(st.status.key), actions: '' })) ?? []}
          columns={[
            { key: 'kind', label: 'Strategy', render: (r) => <strong>{r.kind}</strong> },
            { key: 'symbols', label: 'Symbols', render: (r) => (r.symbols as string[]).join(', ') },
            { key: 'status', label: 'Status', render: (r) => <span className="small muted">{Object.entries(r.status as Record<string, unknown>).filter(([k]) => k !== 'key').map(([k, v]) => `${k}: ${v}`).join(' · ') || '—'}</span> },
            { key: 'running', label: 'State', render: (r) => (r.running ? <Pill tone="ok">running</Pill> : <Pill tone={r.haltedReason ? 'warn' : 'muted'}>paused</Pill>) },
            {
              key: 'actions',
              label: '',
              render: (r) => {
                const key = String(r.key);
                return (
                  <div className="btn-row">
                    <button className="btn" onClick={() => run(() => api.setStrategyRunning(node.call, key, !r.running as boolean))}>
                      {r.running ? 'Pause' : 'Resume'}
                    </button>
                    <button className="btn" onClick={() => confirm(`Remove strategy ${String(r.kind)}? Its resting orders will be cancelled.`) && run(() => api.removeStrategy(node.call, key), 'Strategy removed')}>
                      Remove
                    </button>
                  </div>
                );
              },
            },
          ]}
          empty="No strategies yet. Configure one below."
        />
      </Card>

      <Card title="Add a strategy">
        <div className="grid grid-2">
          <div className="field">
            <span className="field-label">Strategy</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as StrategyKind)}>
              {STRATEGY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {strategyMeta(k, venue).title}
                </option>
              ))}
            </select>
            <span className="field-help">{meta.description}</span>
          </div>
          <div>
            <strong>Feasibility on {venue} with your current balance</strong>
            {feasibility ? (
              <div className="checklist mt">
                {feasibility.issues.map((i, idx) => (
                  <div key={idx} className={`check check-${i.level === 'error' ? 'bad' : i.level === 'warn' ? 'warn' : 'ok'}`}>
                    <span className="mark">{i.level === 'error' ? '✕' : i.level === 'warn' ? '!' : '✓'}</span>
                    <span className="detail">{i.message}</span>
                  </div>
                ))}
                {feasibility.suggested ? (
                  <button className="btn" onClick={applySuggested}>
                    Apply suggested fix ({Object.entries(feasibility.suggested).map(([k, v]) => `${k}=${v}`).join(', ')})
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="muted small mt">Unlock the node once so instrument metadata (minimum sizes, fees) can be loaded.</p>
            )}
          </div>
        </div>
        <div className="form-grid mt">
          {schema.map((f) => (
            <Field key={f.key} spec={f} value={params[f.key]} onChange={(v) => setParams((p) => ({ ...p, [f.key]: v }))} />
          ))}
        </div>
        <div className="btn-row mt">
          <button className="btn btn-primary" onClick={() => run(addStrategy, 'Strategy added')} disabled={!feasibility?.ok}>
            Add strategy
          </button>
          {cal && cal !== 'none' && cal.recommendedParams ? (
            <button className="btn" onClick={applyCalibrated}>
              Use calibrated parameters
            </button>
          ) : null}
        </div>
      </Card>

      <Card title="Nightly calibration (cold path)">
        {cal === undefined ? (
          <p className="muted small">Loading…</p>
        ) : cal === 'none' ? (
          <p className="muted small">No calibration published for {venue} yet. The GitHub Action publishes one after its first nightly run.</p>
        ) : (
          <div className="grid grid-2">
            <div>
              <div className="row mb">
                <strong>{meta.title}</strong>
                {cal.verdict === 'recommended' ? <Pill tone="ok">parameters recommended</Pill> : <Pill tone="warn">no parameter set passed</Pill>}
              </div>
              <dl className="kv">
                <dt>Window</dt>
                <dd className="small">{cal.window.from.slice(0, 10)} → {cal.window.to.slice(0, 10)} ({cal.window.bars} daily bars; out-of-sample from {cal.window.split.slice(0, 10)})</dd>
                <dt>Out-of-sample return</dt>
                <dd className={cal.outOfSample && cal.outOfSample.totalReturn >= 0 ? 'pos' : 'neg'}>{cal.outOfSample ? fmtPct(cal.outOfSample.totalReturn * 100) : '—'}</dd>
                <dt>Buy &amp; hold, same window</dt>
                <dd className={cal.benchmark.buyAndHoldOosReturn >= 0 ? 'pos' : 'neg'}>{fmtPct(cal.benchmark.buyAndHoldOosReturn * 100)}</dd>
                <dt>Out-of-sample Sharpe</dt>
                <dd>{cal.outOfSample ? cal.outOfSample.sharpe.toFixed(2) : '—'}</dd>
                <dt>Max drawdown</dt>
                <dd>{cal.outOfSample ? fmtPct(cal.outOfSample.maxDrawdown * 100, 1, false) : '—'}</dd>
                <dt>Trades / fees</dt>
                <dd>{cal.outOfSample ? `${cal.outOfSample.trades} / ${fmt(cal.outOfSample.feesPaid, 3)} USDT` : '—'}</dd>
                <dt>Under 2× slippage</dt>
                <dd className={(cal.outOfSample?.stressedReturn ?? 0) >= 0 ? 'pos' : 'neg'}>{cal.outOfSample ? fmtPct(cal.outOfSample.stressedReturn * 100) : '—'}</dd>
                <dt>Published</dt>
                <dd className="small">{new Date(cal.generatedAt).toLocaleString()}</dd>
              </dl>
            </div>
            <div>
              <p className="small muted">
                Every night a GitHub Action replays this strategy on fresh exchange candles, splits history into in-sample and out-of-sample windows, and only recommends parameters
                whose out-of-sample Sharpe ≥ 0.5 with enough trades and a return that survives doubled slippage. Past performance is not a forecast.
              </p>
              <Table
                rows={cal.candidates.map((c) => ({ params: Object.entries(c.params).map(([k, v]) => `${k}=${v}`).join(' '), verdict: c.recommended ? 'yes' : 'no', sharpe: c.oos.sharpe, ret: c.oos.totalReturn, trades: c.oos.trades }))}
                columns={[
                  { key: 'params', label: 'Parameters', render: (r) => <span className="small">{r.params}</span> },
                  { key: 'verdict', label: 'Recommended', render: (r) => (r.verdict === 'yes' ? <Pill tone="ok">yes</Pill> : <span className="muted">no</span>) },
                  { key: 'sharpe', label: 'OOS Sharpe', align: 'right', render: (r) => Number(r.sharpe).toFixed(2) },
                  { key: 'ret', label: 'OOS return', align: 'right', render: (r) => <span className={Number(r.ret) >= 0 ? 'pos' : 'neg'}>{fmtPct(Number(r.ret) * 100, 1)}</span> },
                  { key: 'trades', label: 'Trades', align: 'right' },
                ]}
              />
            </div>
          </div>
        )}
      </Card>

      <Card title="Reality check — fees at your size">
        <p className="small muted">
          At small account sizes, fees and the spread matter more than the strategy. Taker fee on {venue} ≈ {(taker * 100).toFixed(2)} % per side, so a round trip costs ≈ {breakEven.toFixed(2)} % before
          slippage. Nothing here guarantees a profit; the point of this panel is to show the hurdle honestly.
        </p>
        <div className="form-grid mt mb">
          <label className="field">
            <span className="field-label">Capital (USDT)</span>
            <input type="number" value={reality.capital} onChange={(e) => setReality({ ...reality, capital: e.target.value })} />
          </label>
          <label className="field">
            <span className="field-label">Round trips per month</span>
            <input type="number" value={reality.tradesPerMonth} onChange={(e) => setReality({ ...reality, tradesPerMonth: e.target.value })} />
          </label>
        </div>
        <div className="grid grid-3">
          <Stat small label="Round-trip cost" value={`${breakEven.toFixed(2)}%`} sub={`${fmt((cap * breakEven) / 100, 3)} USDT per round trip`} />
          <Stat small label="Fees per month" value={`${fmt(feePerMonth, 3)} USDT`} sub={`${fmtPct(cap ? (feePerMonth / cap) * 100 : 0, 1, false)} of capital`} tone={cap && feePerMonth / cap > 0.02 ? 'bad' : undefined} />
          <Stat small label="Monthly return needed to break even" value={fmtPct(cap ? (feePerMonth / cap) * 100 : 0, 2, false)} sub="before any profit" />
        </div>
      </Card>
    </div>
  );
}
