import { useEffect, useState } from 'react';
import type { NodeState, RunFn } from '../App';
import { api } from '../useNode';
import { Card, Pill, fmt } from '../components';
import type { AccountInfo, Credentials, ProbeCheckResult, ProbeResult, VenueId } from '../../core/types';

const VENUE_INFO: Record<VenueId, { name: string; orderEntry: string; minOrder: string; note: string }> = {
  binance: {
    name: 'Binance Spot',
    orderEntry: 'WebSocket API (REST POST is not browser-permitted)',
    minOrder: '≈ 5 USDT per order',
    note: 'HMAC keys sign every request; Ed25519 keys (where the browser supports them) enable push fills. Binance is not available in every country.',
  },
  okx: {
    name: 'OKX',
    orderEntry: 'REST + WebSocket (browser CORS permitted)',
    minOrder: '≈ 0.5 USDT per order (BTC)',
    note: 'Best fit for small accounts: sub-dollar minimum order sizes. Trading keys not bound to an IP expire after 14 days of inactivity.',
  },
};

export function Connect({ node, run, venue, setVenue, onUnlocked }: { node: NodeState; run: RunFn; venue: VenueId; setVenue: (v: VenueId) => void; onUnlocked: () => void }) {
  const [probe, setProbe] = useState<Record<string, ProbeResult | 'running' | 'failed'>>({});
  const [hasVault, setHasVault] = useState<boolean | null>(null);
  const [form, setForm] = useState<{ apiKey: string; secret: string; passphrase: string; keyType: 'hmac' | 'ed25519'; demo: boolean }>({ apiKey: '', secret: '', passphrase: '', keyType: 'hmac', demo: false });
  const [pass1, setPass1] = useState('');
  const [pass2, setPass2] = useState('');
  const [unlockPass, setUnlockPass] = useState('');
  const [account, setAccount] = useState<AccountInfo | null>(node.snapshot?.account ?? null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api.hasVault(node.call).then(setHasVault).catch(() => setHasVault(false));
  }, [node.call]);
  useEffect(() => {
    if (node.snapshot?.account) setAccount(node.snapshot.account);
  }, [node.snapshot?.account]);

  const doProbe = async (v: VenueId) => {
    setProbe((p) => ({ ...p, [v]: 'running' }));
    try {
      const r = await api.probe(node.call, v);
      setProbe((p) => ({ ...p, [v]: r }));
    } catch (err) {
      setProbe((p) => ({ ...p, [v]: 'failed' }));
      throw err;
    }
  };

  const saveKeys = async () => {
    if (pass1.length < 8) throw new Error('Passphrase must be at least 8 characters.');
    if (pass1 !== pass2) throw new Error('Passphrases do not match.');
    const creds: Credentials = { venue, apiKey: form.apiKey.trim(), secret: form.secret.trim(), keyType: form.keyType, ...(venue === 'okx' ? { passphrase: form.passphrase.trim(), demo: form.demo } : {}) };
    await api.saveCredentials(node.call, venue, creds, pass1);
    setForm({ apiKey: '', secret: '', passphrase: '', keyType: 'hmac', demo: false });
    setPass1('');
    setPass2('');
    setHasVault(true);
  };

  const unlock = async () => {
    const acct = (await api.unlock(node.call, unlockPass)) as AccountInfo;
    setUnlockPass('');
    setAccount(acct);
    onUnlocked();
  };

  const p = probe[venue];
  const info = VENUE_INFO[venue];
  const checks: ProbeCheckResult[] = p && p !== 'running' && p !== 'failed' ? p.checks : [];

  return (
    <div className="grid">
      <Card title="1 · Choose venue and run the pre-flight">
        <div className="form-grid mb">
          <label className="field">
            <span className="field-label">Exchange</span>
            <select value={venue} onChange={(e) => setVenue(e.target.value as VenueId)}>
              <option value="okx">OKX — smallest order minimums</option>
              <option value="binance">Binance Spot</option>
            </select>
          </label>
          <div className="field">
            <span className="field-label">Order entry</span>
            <span className="small muted" style={{ marginTop: 8 }}>{info.orderEntry}</span>
          </div>
          <div className="field">
            <span className="field-label">Minimum order</span>
            <span className="small muted" style={{ marginTop: 8 }}>{info.minOrder}</span>
          </div>
        </div>
        <div className="btn-row">
          <button className="btn btn-primary" onClick={() => run(() => doProbe(venue))} disabled={p === 'running'}>
            {p === 'running' ? 'Running…' : 'Run pre-flight'}
          </button>
        </div>
        <div className="notice notice-info mt">
          <p>{info.note}</p>
        </div>
        {checks.length ? (
          <div className="checklist mt">
            {checks.map((c) => (
              <div key={c.check} className={`check check-${c.ok ? 'ok' : 'bad'}`}>
                <span className="mark">{c.ok ? '✓' : '✕'}</span>
                <span className="name">{c.check}</span>
                <span className="muted small num">{c.ms !== undefined ? `${c.ms.toFixed(0)} ms` : ''}</span>
                <span className="detail">{c.detail}</span>
              </div>
            ))}
            {p && p !== 'running' && p !== 'failed' ? (
              <div className="small muted" style={{ marginTop: 6 }}>
                Overall: {p.ok ? <Pill tone="ok">ready</Pill> : <Pill tone="bad">not ready from this network/browser</Pill>} · clock offset {p.clockOffsetMs.toFixed(0)} ms
              </div>
            ) : null}
          </div>
        ) : null}
        {p === 'failed' ? <div className="notice notice-bad mt">Pre-flight could not reach the venue from this network.</div> : null}
      </Card>

      <Card title="2 · Link a trade-only API key">
        <div className="notice notice-warn mb">
          <p>
            <strong>Create the key with trading permission only — never withdrawals.</strong> Xecution refuses keys that can withdraw. Limit the key to your spot account and, if your
            exchange offers it, restrict it to trusted behaviour. Your key and secret are encrypted with your passphrase before they touch storage and are decrypted only inside the
            execution worker.
          </p>
        </div>
        <div className="form-grid mb">
          <label className="field">
            <span className="field-label">API key</span>
            <input value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} autoComplete="off" spellCheck={false} />
          </label>
          <label className="field">
            <span className="field-label">Secret{venue === 'binance' && form.keyType === 'ed25519' ? ' (base64 Ed25519 private key)' : ''}</span>
            <input type="password" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} autoComplete="off" />
          </label>
          {venue === 'okx' ? (
            <label className="field">
              <span className="field-label">Passphrase</span>
              <input type="password" value={form.passphrase} onChange={(e) => setForm({ ...form, passphrase: e.target.value })} autoComplete="off" />
            </label>
          ) : (
            <label className="field">
              <span className="field-label">Key type</span>
              <select value={form.keyType} onChange={(e) => setForm({ ...form, keyType: e.target.value as 'hmac' | 'ed25519' })}>
                <option value="hmac">HMAC-SHA256 (universal)</option>
                <option value="ed25519">Ed25519 (push fills; needs a modern browser)</option>
              </select>
            </label>
          )}
          {venue === 'okx' ? (
            <label className="check">
              <input type="checkbox" checked={form.demo} onChange={(e) => setForm({ ...form, demo: e.target.checked })} />
              <span className="name">Demo trading key (OKX simulated environment)</span>
              <span className="detail">Use only to verify your setup end-to-end before funding. Demo orders are not real trades.</span>
            </label>
          ) : null}
        </div>
        <div className="form-grid mb">
          <label className="field">
            <span className="field-label">Passphrase (encrypts your keys on this device)</span>
            <input type="password" value={pass1} onChange={(e) => setPass1(e.target.value)} autoComplete="new-password" />
            <span className="field-help">At least 8 characters. If you forget it, delete the vault below and re-enter your keys — we cannot recover it.</span>
          </label>
          <label className="field">
            <span className="field-label">Repeat passphrase</span>
            <input type="password" value={pass2} onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" />
          </label>
        </div>
        <div className="btn-row">
          <button className="btn btn-primary" onClick={() => run(async () => { setBusy('save'); await saveKeys(); setBusy(null); }, 'API key encrypted and saved on this device')} disabled={busy !== null || !form.apiKey || !form.secret}>
            {hasVault ? 'Encrypt & replace saved key' : 'Encrypt & save key'}
          </button>
        </div>
      </Card>

      <Card title="3 · Unlock and verify permissions">
        {node.snapshot?.unlocked && account ? (
          <div className="kv">
            <dt>Status</dt>
            <dd>
              <Pill tone="ok">unlocked</Pill>
            </dd>
            <dt>Account</dt>
            <dd>{account.accountType ?? '—'} on {account.venue}</dd>
            <dt>Can trade</dt>
            <dd>{account.canTrade ? <span className="pos">yes</span> : <span className="neg">no</span>}</dd>
            <dt>Can withdraw</dt>
            <dd>{account.canWithdraw ? <span className="neg">yes — refused</span> : <span className="pos">no (required)</span>}</dd>
            <dt>Balances</dt>
            <dd>{account.balances.map((b) => `${b.asset}: ${fmt(b.free, 6)}`).join(' · ') || 'none'}</dd>
            <dt></dt>
            <dd>
              <div className="btn-row">
                <button className="btn" onClick={() => run(() => api.lock(node.call).then(() => setAccount(null)), 'Node locked')}>
                  Lock now
                </button>
              </div>
            </dd>
          </div>
        ) : (
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Passphrase</span>
              <input type="password" value={unlockPass} onChange={(e) => setUnlockPass(e.target.value)} autoComplete="current-password" onKeyDown={(e) => e.key === 'Enter' && unlockPass && run(() => unlock(), 'Unlocked — permissions verified')} />
            </label>
            <div className="field" style={{ justifyContent: 'flex-end' }}>
              <button className="btn btn-primary" onClick={() => run(() => unlock(), 'Unlocked — permissions verified')} disabled={!unlockPass || !hasVault}>
                Unlock node
              </button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
