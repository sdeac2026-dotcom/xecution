import { useMemo, useState } from 'react';
import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card, Pill } from '../components';
import type { JournalEvent } from '../../core/types';

const INTERESTING = new Set(['FILL', 'ORDER_ACK', 'ORDER_REJECT', 'ORDER_CANCEL', 'RISK_REJECT', 'NODE_HALT', 'DEAD_MAN_SWITCH', 'RECONCILE_MISMATCH', 'ERROR', 'STRATEGY_START', 'STRATEGY_STOP', 'NODE_START', 'NODE_STOP', 'INTENT', 'ORDER_SUBMIT']);

function summarize(e: JournalEvent): string {
  const p = e.payload as Record<string, unknown> | null;
  if (!p) return '';
  switch (e.type) {
    case 'FILL': {
      const f = p['fill'] as Record<string, string>;
      return `${f['side']} ${Number(f['qty']).toFixed(6)} ${f['symbol']} @ ${Number(f['price']).toFixed(2)} (fee ${Number(f['fee']).toFixed(6)} ${f['feeAsset']}) via ${String(p['strategyId'])}`;
    }
    case 'INTENT': {
      return `${String(p['side'])} ${String(p['type'])} ${String(p['symbol'])} ${p['price'] ? `@ ${p['price']} ` : ''}${p['qty'] ? `qty ${p['qty']}` : ''}${p['quoteQty'] ? `quote ${p['quoteQty']}` : ''} — ${String(p['reason'])}`;
    }
    case 'RISK_REJECT':
      return `${String(p['reason'])}: ${String(p['detail'] ?? '')}`;
    case 'ORDER_REJECT': {
      const o = p['order'] as Record<string, string>;
      return `${o['symbol']} ${o['side']} rejected: ${o['error'] ?? ''}`;
    }
    case 'ORDER_ACK':
    case 'ORDER_SUBMIT':
    case 'ORDER_CANCEL': {
      const o = p['order'] as Record<string, string>;
      return `${o['symbol']} ${o['side']} ${o['type']} @ ${o['price']} qty ${o['qty'] ?? ''} [${o['status']}] (${o['strategyId']})`;
    }
    case 'NODE_HALT':
    case 'DEAD_MAN_SWITCH':
    case 'NODE_START':
    case 'NODE_STOP':
      return JSON.stringify(p);
    case 'ERROR':
      return `${String(p['where'])}: ${String(p['message'])}`;
    default:
      return '';
  }
}

export function Journal({ node, run }: { node: NodeState; run: RunFn }) {
  const [filter, setFilter] = useState<'important' | 'all'>('important');
  const [verify, setVerify] = useState<{ ok: boolean; brokenAt: number | null; events: number } | null>(null);
  const rows = useMemo(() => (filter === 'all' ? node.events : node.events.filter((e) => INTERESTING.has(e.type))), [node.events, filter]);

  return (
    <div className="grid">
      <Card
        title="Execution journal"
       
        right={
          <div className="btn-row">
            <select className="select" value={filter} onChange={(e) => setFilter(e.target.value as 'important' | 'all')}>
              <option value="important">Important events</option>
              <option value="all">Everything</option>
            </select>
            <button className="btn" onClick={() => run(async () => setVerify(await api.verifyJournal(node.call)))}>
              Verify hash chain
            </button>
            <button
              className="btn"
              onClick={() => {
                run(async () => {
                  const text = await api.exportJournal(node.call);
                  const blob = new Blob([text], { type: 'text/csv' });
                  const a = document.createElement('a');
                  a.href = URL.createObjectURL(blob);
                  a.download = `xecution-journal-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(a.href);
                }, 'Journal exported');
              }}
            >
              Export CSV
            </button>
            <button className="btn" onClick={() => confirm('Erase the entire journal on this device? Export it first if you need it for taxes.') && run(() => api.clearJournal(node.call), 'Journal cleared')}>
              Clear
            </button>
          </div>
        }
      >
        {verify ? (
          <div className={`notice mb ${verify.ok ? 'notice-info' : 'notice-bad'}`}>
            {verify.ok ? <Pill tone="ok">chain intact</Pill> : <Pill tone="bad">chain broken at #{verify.brokenAt}</Pill>} {verify.events} events verified against their SHA-256 hash chain.
          </div>
        ) : null}
        <div className="log">
          {rows.length === 0 ? <div className="muted">No events yet.</div> : null}
          {rows.map((e) => (
            <div key={e.seq} className={`type-${e.type}`}>
              <span className="t">#{e.seq} {new Date(e.ts).toISOString().slice(11, 23)}</span> {e.type.padEnd(18)} {summarize(e)}
            </div>
          ))}
        </div>
        <p className="small muted mt">
          Every order, fill, rejection and operator action is appended with a SHA-256 hash chain so later edits are detectable. Keep CSV exports for accounting. This log is not financial advice
          nor an official tax record; fees are recorded as reported by the venue.
        </p>
      </Card>
    </div>
  );
}
