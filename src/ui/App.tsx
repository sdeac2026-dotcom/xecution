import { useEffect, useState, type ReactNode } from 'react';
import { useNode } from './useNode';
import { Dashboard } from './screens/Dashboard';
import { Connect } from './screens/Connect';
import { Strategies } from './screens/Strategies';
import { Replay } from './screens/Replay';
import { Journal } from './screens/Journal';
import { Settings } from './screens/Settings';
import { Pill, fmt, fmtPct, ErrorBoundary } from './components';
import type { VenueId } from '../core/types';

type Tab = 'dashboard' | 'connect' | 'strategies' | 'replay' | 'journal' | 'settings';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'connect', label: 'Connect' },
  { id: 'strategies', label: 'Strategies' },
  { id: 'replay', label: 'Replay' },
  { id: 'journal', label: 'Journal' },
  { id: 'settings', label: 'Settings' },
];

const PHASE_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'muted' | 'accent'> = { locked: 'muted', ready: 'accent', running: 'ok', halted: 'bad', offline: 'bad' };

export function App() {
  const node = useNode();
  const [tab, setTab] = useState<Tab>('dashboard');
  const [venue, setVenue] = useState<VenueId>((localStorage.getItem('xecution.venue') as VenueId) || 'binance');
  const [toast, setToast] = useState<string | null>(null);
  const snap = node.snapshot;

  useEffect(() => {
    localStorage.setItem('xecution.venue', venue);
  }, [venue]);
  useEffect(() => {
    if (!node.lockedNotice) return;
    setToast(node.lockedNotice);
    node.clearLockedNotice();
    setTab('connect');
  }, [node.lockedNotice, node]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const run = async (fn: () => Promise<unknown>, okMsg?: string) => {
    try {
      await fn();
      if (okMsg) setToast(okMsg);
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    }
  };

  const phase = snap?.phase ?? 'locked';
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="logo">X</div>
          <div>
            <h1>Xecution</h1>
            <div className="tag">browser-native crypto execution node</div>
          </div>
        </div>
        <div className="topstats">
          <div className="topstat">
            <div className="l">Node</div>
            <div className="v">
              <Pill tone={PHASE_TONE[phase]}>{phase}</Pill>
            </div>
          </div>
          <div className="topstat">
            <div className="l">Venue</div>
            <div className="v">{snap?.venue ?? venue}</div>
          </div>
          <div className="topstat">
            <div className="l">Equity</div>
            <div className="v">{fmt(snap?.equity)} USDT</div>
          </div>
          <div className="topstat">
            <div className="l">24h P&L</div>
            <div className={`v ${Number(snap?.dayPnl) >= 0 ? 'pos' : 'neg'}`}>
              {fmt(snap?.dayPnl, 4)} ({fmtPct(snap?.dayPnlPct)})
            </div>
          </div>
        </div>
      </header>
      <nav className="nav">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
        <span className="spacer" />
        {snap?.risk.halted ? <Pill tone="bad">halted: {snap.risk.halted.reason}</Pill> : null}
        {!snap?.connected && phase === 'running' ? <Pill tone="warn">disconnected</Pill> : null}
      </nav>
      <ErrorBoundary>
        {tab === 'dashboard' ? <Dashboard node={node} run={run} onConnect={() => setTab('connect')} /> : null}
        {tab === 'connect' ? <Connect node={node} run={run} venue={venue} setVenue={setVenue} onUnlocked={() => setTab('strategies')} /> : null}
        {tab === 'strategies' ? <Strategies node={node} run={run} venue={venue} /> : null}
        {tab === 'replay' ? <Replay node={node} run={run} venue={venue} /> : null}
        {tab === 'journal' ? <Journal node={node} run={run} /> : null}
        {tab === 'settings' ? <Settings node={node} run={run} /> : null}
      </ErrorBoundary>
      {toast ? (
        <div className="toast" role="status">
          <button onClick={() => setToast(null)}>✕</button>
          {toast}
        </div>
      ) : null}
      <footer className="muted small" style={{ marginTop: 28, textAlign: 'center' }}>
        Not financial advice. Crypto assets are volatile; you can lose your entire investment. Keys are encrypted in this browser and never leave it.
      </footer>
    </div>
  );
}

export type RunFn = (fn: () => Promise<unknown>, okMsg?: string) => Promise<void>;
export type NodeState = ReturnType<typeof useNode>;

export function Section({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      <header className="card-head">
        <h3>{title}</h3>
        {right}
      </header>
      {children}
    </section>
  );
}
