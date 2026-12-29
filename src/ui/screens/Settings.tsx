import { useEffect, useState } from 'react';
import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card } from '../components';
import { DEFAULT_RISK_LIMITS } from '../../core/types';
import type { RiskLimits } from '../../core/types';

const FIELDS: Array<{ key: keyof RiskLimits; label: string; help: string }> = [
  { key: 'maxOrderNotional', label: 'Max order value (USDT)', help: 'Hard cap on any single order, regardless of what a strategy asks for.' },
  { key: 'maxInventoryQuote', label: 'Max holding per asset (USDT)', help: 'Largest value of one asset you are willing to hold.' },
  { key: 'maxDailyDrawdownPct', label: 'Daily drawdown halt (%)', help: 'Kill switch trips when 24h P&L falls below this.' },
  { key: 'maxPriceDeviationBps', label: 'Fat-finger band (bps from mid)', help: 'Orders priced further than this from mid are rejected. Grids declare their own wider band.' },
  { key: 'maxConsecutiveRejects', label: 'Halt after N venue rejections', help: 'Protects against a misconfigured strategy hammering the venue.' },
  { key: 'orderCooldownMs', label: 'Order cooldown (ms)', help: 'Minimum gap between two placements; protects the rate budget.' },
];

export function Settings({ node, run }: { node: NodeState; run: RunFn }) {
  const [limits, setLimits] = useState<RiskLimits>({ ...DEFAULT_RISK_LIMITS });
  const [autoLock, setAutoLock] = useState(30);
  useEffect(() => {
    api.setRisk(node.call, {}).then((l) => setLimits({ ...DEFAULT_RISK_LIMITS, ...(l as RiskLimits) })).catch(() => undefined);
  }, [node.call]);

  const save = () => run(async () => {
    const next = Object.fromEntries(FIELDS.map((f) => [f.key, typeof DEFAULT_RISK_LIMITS[f.key] === 'string' ? String(limits[f.key]) : Number(limits[f.key])])) as unknown as RiskLimits;
    setLimits((await api.setRisk(node.call, next)) as RiskLimits);
    await api.setAutoLock(node.call, autoLock);
  }, 'Risk limits saved');

  return (
    <div className="grid">
      <Card title="Pre-trade risk limits">
        <p className="small muted">
          These run inline before every order (paper §6). They apply on top of each strategy's own rules and cannot be bypassed by a strategy. Changes take effect immediately.
        </p>
        <div className="form-grid mt">
          {FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span className="field-label">{f.label}</span>
              <input type={typeof DEFAULT_RISK_LIMITS[f.key] === 'string' ? 'text' : 'number'} value={String(limits[f.key])} onChange={(e) => setLimits((l) => ({ ...l, [f.key]: e.target.value }))} />
              <span className="field-help">{f.help}</span>
            </label>
          ))}
          <label className="field">
            <span className="field-label">Auto-lock after inactivity (minutes)</span>
            <input type="number" value={autoLock} min={1} onChange={(e) => setAutoLock(Number(e.target.value))} />
            <span className="field-help">Credentials are dropped from memory and you must re-enter your passphrase.</span>
          </label>
        </div>
        <div className="btn-row mt">
          <button className="btn btn-primary" onClick={save}>
            Save limits
          </button>
        </div>
      </Card>

      <Card title="What this node will never do">
        <div className="checklist">
          {[
            'Never use an API key with withdrawal permission (it is refused at unlock).',
            'Never place an order that fails the risk gate, whatever a strategy asks for.',
            'Never retry an order blindly after a timeout: it is reconciled by client order id first.',
            'Never send your credentials outside this browser: signing happens locally, orders go straight to the exchange.',
            'Never keep quoting after a long disconnect: resting orders are cancelled (dead-man\'s switch).',
            'Never promise profits. Strategies are tools with costs; the Replay and calibration panels show the evidence.',
          ].map((t) => (
            <div key={t} className="check check-ok">
              <span className="mark">✓</span>
              <span className="detail">{t}</span>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Keep this tab open">
        <p className="small muted">
          The node is this browser tab. Closing it, sleeping the device or losing connectivity stops execution; after a disconnect longer than 15 seconds the dead-man's switch cancels resting
          orders when the connection returns. Browsers throttle background tabs — keep Xecution in a visible window (or a pinned tab) while strategies are running, and check the Dashboard's
          reconcile indicator regularly.
        </p>
      </Card>
    </div>
  );
}
