import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card, Pill, Stat, Table, Sparkline, fmt, fmtMs, fmtPct, timeAgo } from '../components';

export function Dashboard({ node, run, onConnect }: { node: NodeState; run: RunFn; onConnect: () => void }) {
  const s = node.snapshot;
  const running = s?.phase === 'running';

  return (
    <div className="grid">
      {!s?.unlocked ? (
        <div className="card hero">
          <h2>Your trading node runs here, in this browser.</h2>
          <p>
            Xecution connects directly to the exchange with API keys that stay encrypted on this device. There is no server, no account with us, and no custody of your funds. Start by
            running the connectivity pre-flight and linking a <strong>trade-only</strong> API key.
          </p>
          <div className="btn-row" style={{ justifyContent: 'center' }}>
            <button className="btn btn-primary btn-lg" onClick={onConnect}>
              Connect an exchange
            </button>
          </div>
          <div className="steps">
            <div className="step">
              <div className="n">1</div>
              <h4>Pre-flight</h4>
              <p>Checks reachability, browser CORS permission, clock drift and the order-entry WebSocket for your venue.</p>
            </div>
            <div className="step">
              <div className="n">2</div>
              <h4>Link a trade-only key</h4>
              <p>Keys with withdrawal permission are refused. Credentials are AES-encrypted with your passphrase.</p>
            </div>
            <div className="step">
              <div className="n">3</div>
              <h4>Choose a strategy</h4>
              <p>Pick from fee-aware strategies, see the venue-minimum feasibility check and the nightly calibration verdict.</p>
            </div>
            <div className="step">
              <div className="n">4</div>
              <h4>Start the node</h4>
              <p>Every order passes the risk gate. The kill switch and dead-man's switch are always armed.</p>
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid grid-4">
        <Stat label="Node phase" value={<Pill tone={s?.phase === 'running' ? 'ok' : s?.phase === 'halted' ? 'bad' : 'muted'}>{s?.phase ?? 'locked'}</Pill>} sub={s?.connected ? 'venue connection open' : 'venue connection closed'} />
        <Stat label="Equity" value={`${fmt(s?.equity, 4)} USDT`} sub={`day start ${fmt(s?.dayStartEquity, 4)}`} />
        <Stat label="24h P&L" value={`${fmt(s?.dayPnl, 4)}`} sub={fmtPct(s?.dayPnlPct)} tone={Number(s?.dayPnl) > 0 ? 'ok' : Number(s?.dayPnl) < 0 ? 'bad' : undefined} />
        <Stat label="Orders / fills" value={`${s?.metrics.counters.ordersPlaced ?? 0} / ${s?.metrics.counters.fills ?? 0}`} sub={`${s?.metrics.counters.riskRejects ?? 0} risk rejects · ${s?.metrics.counters.ordersRejected ?? 0} venue rejects`} />
        <Stat label="Order latency p50 / p95" value={`${fmtMs(s?.metrics.orderLatency.p50 ?? 0)} / ${fmtMs(s?.metrics.orderLatency.p95 ?? 0)}`} sub={`${s?.metrics.orderLatency.n ?? 0} samples (submit → ack)`} />
        <Stat label="Fees paid" value={Object.entries(s?.metrics.fees ?? {}).map(([a, v]) => `${fmt(v, 6)} ${a}`).join(', ') || '0'} sub="since this session began" />
        <Stat label="Markout +10s" value={s?.metrics.markout['10s'] !== undefined ? fmtPct((s.metrics.markout['10s'] as number) * 100, 3) : '—'} sub={`${s?.metrics.markout.n ?? 0} fills sampled; positive = fills in your favour`} />
        <Stat label="Reconcile" value={s?.lastReconcile ? <Pill tone={s.lastReconcile.ok ? 'ok' : 'bad'}>{s.lastReconcile.ok ? 'ok' : 'mismatch'}</Pill> : '—'} sub={s?.lastReconcile ? `${s.lastReconcile.detail} · ${timeAgo(s.lastReconcile.at)}` : 'waiting'} />
      </div>

      {s?.unlocked ? (
        <>
          <Card title="Market">
            <Table
              rows={Object.entries(s.tickers).map(([symbol, t]) => ({ symbol, ...t, history: node.priceHistory[symbol] ?? [] }))}
              columns={[
                { key: 'symbol', label: 'Symbol' },
                { key: 'bid', label: 'Bid', align: 'right', render: (r) => fmt(r.bid, 2) },
                { key: 'ask', label: 'Ask', align: 'right', render: (r) => fmt(r.ask, 2) },
                { key: 'mid', label: 'Mid', align: 'right', render: (r) => fmt(r.mid, 2) },
                { key: 'ts', label: 'Tick', render: (r) => timeAgo(r.ts as number) },
                { key: 'history', label: '', render: (r) => <Sparkline values={r.history as number[]} /> },
              ]}
              empty="No market data yet. Start the node to subscribe."
            />
          </Card>

          <Card title="Balances">
            <Table
              rows={s.balances.map((b) => ({ asset: b.asset, free: b.free, locked: b.locked, value: (Number(b.free) + Number(b.locked)) * Number(s.prices[b.asset] ?? (b.asset === 'USDT' ? 1 : 0)) }))}
              columns={[
                { key: 'asset', label: 'Asset' },
                { key: 'free', label: 'Free', align: 'right', render: (r) => fmt(r.free, 6) },
                { key: 'locked', label: 'Locked', align: 'right', render: (r) => fmt(r.locked, 6) },
                { key: 'value', label: 'Value (USDT)', align: 'right', render: (r) => fmt(r.value, 4) },
              ]}
            />
          </Card>

          <Card
            title="Strategies"
            right={
              <div className="btn-row">
                <button className="btn" onClick={() => run(() => api.start(node.call), 'Node started')} disabled={!running && s.phase !== 'ready' && s.phase !== 'halted'}>
                  Start node
                </button>
                <button className="btn" onClick={() => run(() => api.stop(node.call), 'Node stopped; resting orders cancelled')} disabled={!running}>
                  Stop
                </button>
                {s.phase === 'halted' ? (
                  <button className="btn btn-ok" onClick={() => run(() => api.resume(node.call), 'Node resumed')}>
                    Resume after halt
                  </button>
                ) : null}
                <button className="btn btn-danger" onClick={() => (confirm('Kill switch: cancel every resting order and halt all strategies?') ? run(() => api.halt(node.call), 'Kill switch engaged') : undefined)} disabled={!running && s.phase !== 'halted'}>
                  KILL SWITCH
                </button>
              </div>
            }
          >
            <Table
              rows={s.strategies.map((st) => ({ kind: st.kind, key: String(st.status.key), running: st.running ? 'yes' : 'no', summary: Object.entries(st.status).filter(([k]) => k !== 'key').map(([k, v]) => `${k}=${v}`).join('  '), halted: st.haltedReason ?? '' }))}
              columns={[
                { key: 'kind', label: 'Strategy', render: (r) => <strong>{r.kind}</strong> },
                { key: 'running', label: 'State', render: (r) => (r.running === 'yes' ? <Pill tone="ok">running</Pill> : <Pill tone={r.halted ? 'warn' : 'muted'}>paused</Pill>) },
                { key: 'summary', label: 'Status', render: (r) => <span className="muted small">{r.summary}</span> },
                { key: 'halted', label: 'Note', render: (r) => <span className="small">{r.halted}</span> },
              ]}
              empty="No strategies configured. Add one under Strategies."
            />
          </Card>

          <Card title="Open orders" right={<button className="btn" onClick={() => run(() => api.cancelAll(node.call), 'Cancel-all sent')} disabled={!s.resting.length}>Cancel all</button>}>
            <Table
              rows={s.resting.map((o) => ({ ...o }))}
              columns={[
                { key: 'symbol', label: 'Symbol' },
                { key: 'side', label: 'Side', render: (r) => <span className={r.side === 'buy' ? 'pos' : 'neg'}>{r.side}</span> },
                { key: 'type', label: 'Type' },
                { key: 'price', label: 'Price', align: 'right', render: (r) => fmt(r.price, 2) },
                { key: 'qty', label: 'Qty', align: 'right', render: (r) => fmt(r.qty, 6) },
                { key: 'filledQty', label: 'Filled', align: 'right', render: (r) => fmt(r.filledQty, 6) },
                { key: 'status', label: 'Status' },
                { key: 'strategyId', label: 'Strategy' },
              ]}
              empty="No resting orders."
            />
          </Card>

          <Card title="Recent fills">
            <Table
              rows={s.recentFills.map((f) => ({ ...f }))}
              columns={[
                { key: 'time', label: 'Time', render: (r) => timeAgo(r.time as number) },
                { key: 'symbol', label: 'Symbol' },
                { key: 'side', label: 'Side', render: (r) => <span className={r.side === 'buy' ? 'pos' : 'neg'}>{r.side}</span> },
                { key: 'price', label: 'Price', align: 'right', render: (r) => fmt(r.price, 2) },
                { key: 'qty', label: 'Qty', align: 'right', render: (r) => fmt(r.qty, 6) },
                { key: 'fee', label: 'Fee', align: 'right', render: (r) => `${fmt(r.fee, 6)} ${r.feeAsset}` },
              ]}
              empty="No fills yet."
            />
          </Card>
        </>
      ) : null}
    </div>
  );
}
