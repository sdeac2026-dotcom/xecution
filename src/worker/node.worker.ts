/**
 * Execution node worker.
 *
 * This is the trust boundary of the app: API credentials are decrypted here,
 * signatures are computed here and orders are sent from here. The UI thread
 * only ever receives redacted snapshots and journal events.
 */
import { ExecutionNode, type NodeSnapshot } from '../core/engine';
import type { Credentials, Instrument, RiskLimits, VenueId } from '../core/types';
import { Journal } from '../core/journal';
import { BinanceAdapter } from '../exchanges/binance/adapter';
import { OkxAdapter } from '../exchanges/okx/adapter';
import { MemoryKv, IdbKv, IdbJournalStorage, openDb } from '../platform/store';
import { Vault, VaultRecord, WrongPassphraseError, type EncryptedBlob } from '../crypto/vault';
import { defaultParamsFor, defaultSymbols, type StrategyKind } from '../strategies';
import { runBacktest, buyAndHold, type BacktestOptions, type BacktestResult } from '../backtest/engine';

export type InMessage =
  | { id: number; type: 'probe'; venue: VenueId }
  | { id: number; type: 'status' }
  | { id: number; type: 'saveCredentials'; venue: VenueId; credentials: Credentials; passphrase: string }
  | { id: number; type: 'unlock'; passphrase: string }
  | { id: number; type: 'lock' }
  | { id: number; type: 'start' }
  | { id: number; type: 'stop' }
  | { id: number; type: 'halt' }
  | { id: number; type: 'resume' }
  | { id: number; type: 'cancelAll' }
  | { id: number; type: 'setRisk'; limits: Partial<RiskLimits> }
  | { id: number; type: 'addStrategy'; kind: StrategyKind; params: Record<string, unknown> }
  | { id: number; type: 'removeStrategy'; key: string }
  | { id: number; type: 'setStrategyRunning'; key: string; running: boolean }
  | { id: number; type: 'updateStrategyParams'; key: string; params: Record<string, unknown> }
  | { id: number; type: 'getJournal'; limit?: number }
  | { id: number; type: 'exportJournal' }
  | { id: number; type: 'clearJournal' }
  | { id: number; type: 'verifyJournal' }
  | { id: number; type: 'runBacktest'; options: Omit<BacktestOptions, 'instruments' | 'candles'> & { symbols: string[] } }
  | { id: number; type: 'loadCalibration'; venue: VenueId; kind: StrategyKind }
  | { id: number; type: 'setAutoLock'; minutes: number }
  | { id: number; type: 'hasVault' };

export type OutMessage =
  | { id: number; type: 'ok'; result: unknown }
  | { id: number; type: 'error'; message: string; code?: string }
  | { id: null; type: 'snapshot'; snapshot: NodeSnapshot }
  | { id: null; type: 'journalEvent'; event: unknown }
  | { id: null; type: 'locked'; reason: string }
  | { id: null; type: 'ready' };

const ctx = self as unknown as { postMessage(m: OutMessage): void; onmessage: ((e: MessageEvent<InMessage>) => void) | null };
const post = (m: OutMessage) => ctx.postMessage(m);
const ok = (id: number, result: unknown) => post({ id, type: 'ok', result });
const fail = (id: number, err: unknown) => post({ id, type: 'error', message: err instanceof Error ? err.message : String(err), code: err instanceof WrongPassphraseError ? 'WRONG_PASSPHRASE' : undefined });

let db: IDBDatabase | null = null;
async function getDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (!db) {
    try {
      db = await openDb();
    } catch {
      db = null;
    }
  }
  return db;
}

let node: ExecutionNode | null = null;
let venue: VenueId = 'binance';
let vault: Vault | null = null;
let journal: Journal = new Journal();
let autoLockMinutes = 30;
let lastActivity = Date.now();

function makeAdapter(v: VenueId) {
  return v === 'okx' ? new OkxAdapter() : new BinanceAdapter();
}

function symbolsFor(): string[] {
  const set = new Set<string>([defaultSymbols(venue).btc]);
  if (node) for (const s of node.strategies.values()) for (const sym of s.symbols()) set.add(sym);
  return [...set];
}

async function ensureNode(v: VenueId): Promise<ExecutionNode> {
  if (node && venue === v) return node;
  if (node) {
    node.lock();
    await node.disconnect();
  }
  venue = v;
  const d = await getDb();
  journal = new Journal(d ? new IdbJournalStorage(d) : undefined);
  await journal.load();
  const n = new ExecutionNode({ adapter: makeAdapter(v), journal, kv: d ? new IdbKv(d) : new MemoryKv() });
  n.onSnapshot((snapshot) => post({ id: null, type: 'snapshot', snapshot }));
  n.onJournal((event) => post({ id: null, type: 'journalEvent', event }));
  node = n;
  return n;
}

async function readVaultRecord(): Promise<VaultRecord | undefined> {
  const d = await getDb();
  if (!d) return undefined;
  const kv = new IdbKv(d);
  return await kv.get<VaultRecord>('vault');
}

async function writeVaultRecord(rec: VaultRecord): Promise<void> {
  const d = await getDb();
  if (!d) throw new Error('Persistent storage is unavailable in this browser (private mode?)');
  await new IdbKv(d).set('vault', rec);
}

async function doLock(reason: string): Promise<void> {
  if (node) node.lock();
  vault?.close();
  vault = null;
  post({ id: null, type: 'locked', reason });
}

setInterval(() => {
  if (vault && autoLockMinutes > 0 && Date.now() - lastActivity > autoLockMinutes * 60_000) {
    void doLock('auto-lock after inactivity');
  }
}, 15_000);

async function handle(m: InMessage): Promise<void> {
  lastActivity = Date.now();
  switch (m.type) {
    case 'probe': {
      const adapter = makeAdapter(m.venue);
      try {
        return ok(m.id, await adapter.probe());
      } finally {
        await adapter.disconnect();
      }
    }
    case 'hasVault':
      return ok(m.id, Boolean(await readVaultRecord()));
    case 'status':
      return ok(m.id, node ? node.snapshot() : null);
    case 'saveCredentials': {
      const rec: VaultRecord = (await readVaultRecord()) ?? { createdAt: Date.now(), check: undefined as unknown as EncryptedBlob, credentials: {} };
      let v: Vault;
      if (rec.check) {
        v = await Vault.open(m.passphrase, { ...rec.check, check: rec.check });
      } else {
        v = await Vault.create(m.passphrase);
        rec.check = await v.makeCheck();
      }
      rec.credentials[m.venue] = await v.encryptJson(m.credentials);
      rec.createdAt = rec.createdAt || Date.now();
      await writeVaultRecord(rec);
      v.close();
      return ok(m.id, { saved: m.venue });
    }
    case 'unlock': {
      const rec = await readVaultRecord();
      if (!rec) throw new Error('No saved credentials. Add an API key first.');
      vault = await Vault.open(m.passphrase, { ...rec.check, check: rec.check });
      const n = await ensureNode(venue);
      const venues = Object.keys(rec.credentials) as VenueId[];
      // Unlock the venue that has credentials (prefer the currently selected one).
      const target = rec.credentials[venue] ? venue : (venues[0] ?? venue);
      const creds = await vault.decryptJson<Credentials>(rec.credentials[target]!);
      const n2 = target === venue ? n : await ensureNode(target);
      const account = await n2.unlock(creds, symbolsFor());
      venue = target;
      return ok(m.id, account);
    }
    case 'lock':
      await doLock('locked by user');
      return ok(m.id, true);
    case 'start':
      if (!node) throw new Error('Unlock first');
      await node.start();
      return ok(m.id, node.snapshot());
    case 'stop':
      if (!node) throw new Error('Unlock first');
      await node.stop();
      return ok(m.id, node.snapshot());
    case 'halt':
      if (!node) throw new Error('Unlock first');
      await node.halt('manual kill switch');
      return ok(m.id, node.snapshot());
    case 'resume':
      if (!node) throw new Error('Unlock first');
      await node.resume();
      return ok(m.id, node.snapshot());
    case 'cancelAll':
      if (!node) throw new Error('Unlock first');
      await node.oms.cancelAll();
      await node.refreshBalances();
      return ok(m.id, node.snapshot());
    case 'setRisk':
      if (!node) throw new Error('Unlock first');
      node.setRiskLimits(m.limits);
      return ok(m.id, node.risk.limits);
    case 'addStrategy':
      if (!node) throw new Error('Unlock first');
      node.addStrategy(m.kind, { ...defaultParamsFor(m.kind, venue), ...m.params });
      return ok(m.id, node.snapshot());
    case 'removeStrategy':
      if (!node) throw new Error('Unlock first');
      await node.removeStrategy(m.key);
      return ok(m.id, node.snapshot());
    case 'setStrategyRunning':
      if (!node) throw new Error('Unlock first');
      await node.setStrategyRunning(m.key, m.running);
      return ok(m.id, node.snapshot());
    case 'updateStrategyParams':
      if (!node) throw new Error('Unlock first');
      await node.updateStrategyParams(m.key, m.params);
      return ok(m.id, node.snapshot());
    case 'getJournal':
      return ok(m.id, m.limit ? journal.events.slice(-m.limit) : journal.events);
    case 'exportJournal':
      return ok(m.id, journal.exportCsv());
    case 'clearJournal':
      await journal.clear();
      return ok(m.id, true);
    case 'verifyJournal':
      return ok(m.id, await journal.verify());
    case 'loadCalibration': {
      const url = `${import.meta.env.BASE_URL}calibration/${m.venue}-${m.kind}.json`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`No calibration published for ${m.venue}/${m.kind} yet`);
      return ok(m.id, await res.json());
    }
    case 'setAutoLock':
      autoLockMinutes = Math.max(1, m.minutes);
      return ok(m.id, autoLockMinutes);
    case 'runBacktest': {
      // Candles and instrument metadata are public: research must not require credentials.
      const adapter = node && node.adapter.venue === m.options.venue ? node.adapter : makeAdapter(m.options.venue);
      const owned = adapter !== node?.adapter;
      const instruments: Record<string, Instrument> = {};
      const candles: BacktestOptions['candles'] = {};
      for (const s of m.options.symbols) {
        const [inst] = await adapter.loadInstruments([s]);
        if (!inst) throw new Error(`Unknown symbol ${s}`);
        instruments[s] = inst;
        candles[s] = await adapter.fetchCandles(s, m.options.intervalMs === 3_600_000 ? '1h' : '1d', 1000);
      }
      const result = runBacktest({ ...m.options, instruments, candles });
      const first = m.options.symbols[0]!;
      const bench = buyAndHold(candles[first]!, m.options.initialQuote, instruments[first]!.takerFee, m.options.slippageBps);
      const out: BacktestResult & { benchmark: BacktestResult['equityCurve'] } = { ...result, benchmark: bench };
      if (owned) await adapter.disconnect();
      return ok(m.id, out);
    }
    default: {
      const m2 = m as InMessage;
      return ok(m2.id, null);
    }
  }
}

ctx.onmessage = (e: MessageEvent<InMessage>) => {
  void handle(e.data).catch((err) => fail(e.data.id, err));
};

post({ id: null, type: 'ready' });
