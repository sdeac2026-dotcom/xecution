import { useEffect, useState } from 'react';
import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card, EquityChart, Field, Stat, Table, fmt, fmtPct } from '../components';
import { defaultParamsFor, STRATEGY_KINDS, strategyMeta } from '../../strategies';
import type { VenueId } from '../../core/types';
import type { StrategyKind } from '../../strategies';
import type { BacktestResult } from '../../backtest/engine';

type Result = BacktestResult & { benchmark: { t: number; equity: number }[] };

export function Replay({ node, run, venue }: { node: NodeState; run: RunFn; venue: VenueId }) {
  const [kind, setKind] = useState<StrategyKind>('momentum');
  const [params, setParams] = useState<Record<string, unknown>>(defaultParamsFor('momentum', venue));
  const [symbols, setSymbols] = useState<string>('');
  const [interval, setInterval_] = useState<'1d' | '1h'>('1d');
  const [capital, setCapital] = useState('20');
  const [slippage, setSlippage] = useState(5);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setParams(defaultParamsFor(kind, venue));
    setSymbols((s) => s || (kind === 'momentum' || kind === 'rebalance' ? (venue === 'okx' ? 'BTC-USDT,ETH-USDT,SOL-USDT' : 'BTCUSDT,ETHUSDT,SOLUSDT') : venue === 'okx' ? 'BTC-USDT' : 'BTCUSDT'));
  }, [kind, venue]);

  const meta = strategyMeta(kind, venue);
  const runIt = async () => {
    setBusy(true);
    try {
      const r = (await api.runBacktest(node.call, {
        venue,
        strategyKind: kind,
        params,
        symbols: symbols.split(',').map((s) => s.trim()).filter(Boolean),
        intervalMs: interval === '1h' ? 3_600_000 : 86_400_000,
        initialQuote: capital,
        slippageBps: slippage,
      })) as Result;
      setResult(r);
    } finally {
      setBusy(false);
    }
  };

  const st = result?.stats;
  const eq = result?.equityCurve.map((p) => p.equity) ?? [];
  const bench = result?.benchmark.map((p) => p.equity) ?? [];

  return (
    <div className="grid">
      <Card title="Replay a strategy on real exchange candles">
        <p className="small muted">
          This is research, not live trading. The same strategy code that runs live is replayed on up to 1 000 candles fetched from {venue} right now. Market orders fill at the next close plus slippage
          and taker fees; maker orders only fill when price trades through them. No queue position, no partial fills — a conservative sanity check.
        </p>
        <div className="form-grid mt">
          <label className="field">
            <span className="field-label">Strategy</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as StrategyKind)}>
              {STRATEGY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {strategyMeta(k, venue).title}
                </option>
              ))}
            </select>
            <span className="field-help">{meta.description}</span>
          </label>
          <label className="field">
            <span className="field-label">Symbols (comma-separated)</span>
            <input value={symbols} onChange={(e) => setSymbols(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">Candle interval</span>
            <select value={interval} onChange={(e) => setInterval_(e.target.value as '1d' | '1h')}>
              <option value="1d">Daily (≈ 2.7 years)</option>
              <option value="1h">Hourly (≈ 42 days)</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Starting capital (USDT)</span>
            <input type="number" value={capital} onChange={(e) => setCapital(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">Slippage (bps, half-spread)</span>
            <input type="number" value={slippage} step={1} onChange={(e) => setSlippage(Number(e.target.value))} />
          </label>
        </div>
        <div className="form-grid mt">
          {meta.schema.map((f) => (
            <Field key={f.key} spec={f} value={params[f.key]} onChange={(v) => setParams((p) => ({ ...p, [f.key]: v }))} />
          ))}
        </div>
        <div className="btn-row mt">
          <button className="btn btn-primary" onClick={() => run(runIt)} disabled={busy}>
            {busy ? 'Replaying…' : 'Run replay'}
          </button>
          <span className="muted small">No keys needed: candles come from the venue's public API.</span>
        </div>
      </Card>

      {result && st ? (
        <>
          <div className="grid grid-4">
            <Stat label="Total return" value={fmtPct(st.totalReturn * 100)} sub={`${fmt(st.days, 0)} days`} tone={st.totalReturn >= 0 ? 'ok' : 'bad'} />
            <Stat label="Buy & hold (first symbol)" value={fmtPct((bench[bench.length - 1]! / Number(capital) - 1) * 100)} sub="same window, no strategy" />
            <Stat label="Annualised (CAGR)" value={fmtPct(st.cagr * 100)} />
            <Stat label="Sharpe (daily)" value={st.sharpe.toFixed(2)} sub={st.sharpe >= 1 ? 'strong for this sample' : st.sharpe >= 0.5 ? 'modest' : 'weak or negative'} />
            <Stat label="Max drawdown" value={fmtPct(st.maxDrawdown * 100, 1, false)} tone="bad" />
            <Stat label="Fills / cycles" value={`${st.fills} / ${st.cycles}`} />
            <Stat label="Fees paid" value={`${fmt(st.feesPaidQuote, 3)} USDT`} sub={`${fmtPct(st.feesPctOfInitial * 100, 1, false)} of starting capital`} tone={st.feesPctOfInitial > 0.1 ? 'warn' : undefined} />
            <Stat label="Risk-gate rejects" value={String(result.riskRejects)} sub="orders blocked before reaching the venue" />
          </div>
          <Card title="Equity curve">
            <EquityChart series={[{ name: 'strategy', values: eq, color: '#4f9cff' }, { name: 'buy & hold', values: bench, color: '#8b98a9' }]} />
            <div className="legend">
              <span style={{ color: '#4f9cff' }}>strategy</span>
              <span style={{ color: '#8b98a9' }}>buy & hold first symbol</span>
            </div>
          </Card>
          <Card title="Fills">
            <Table
              rows={result.fills.map((f, i) => ({ ...f, i }))}
              columns={[
                { key: 'i', label: '#' },
                { key: 't', label: 'Date', render: (r) => new Date(r.t as number).toISOString().slice(0, 10) },
                { key: 'symbol', label: 'Symbol' },
                { key: 'side', label: 'Side', render: (r) => <span className={r.side === 'buy' ? 'pos' : 'neg'}>{String(r.side)}</span> },
                { key: 'price', label: 'Price', align: 'right', render: (r) => fmt(r.price, 2) },
                { key: 'qty', label: 'Qty', align: 'right', render: (r) => fmt(r.qty, 6) },
                { key: 'quoteQty', label: 'Value', align: 'right', render: (r) => fmt(r.quoteQty, 4) },
                { key: 'fee', label: 'Fee', align: 'right', render: (r) => fmt(r.fee, 5) },
                { key: 'reason', label: 'Reason', render: (r) => <span className="small muted">{String(r.reason)}</span> },
              ]}
            />
          </Card>
        </>
      ) : null}
    </div>
  );
}
