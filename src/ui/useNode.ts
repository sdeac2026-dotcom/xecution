/**
 * React binding to the execution-node worker. The UI thread never sees
 * credentials: everything sensitive happens behind `call()`.
 */
import { useEffect, useRef, useState, useCallback } from 'react';
import type { NodeSnapshot } from '../core/engine';
import type { JournalEvent, RiskLimits } from '../core/types';
import type { InMessage, OutMessage } from '../worker/node.worker';
import type { ProbeResult, VenueId, Credentials } from '../core/types';
import type { StrategyKind } from '../strategies';
import type { BacktestResult } from '../backtest/engine';

type Payload<T extends InMessage['type']> = Extract<InMessage, { type: T }>;

export function callWorker<T extends InMessage['type']>(worker: Worker, type: T, payload: Omit<Payload<T>, 'id' | 'type'>, timeoutMs = 30_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const onMsg = (ev: MessageEvent<OutMessage>) => {
      const m = ev.data;
      if (m.id !== id) return;
      worker.removeEventListener('message', onMsg);
      clearTimeout(timer);
      if (m.type === 'ok') resolve(m.result);
      else reject(Object.assign(new Error(m.message), { code: m.code }));
    };
    const timer = setTimeout(() => {
      worker.removeEventListener('message', onMsg);
      reject(new Error(`${type} timed out`));
    }, timeoutMs);
    worker.addEventListener('message', onMsg);
    worker.postMessage({ id, type, ...payload } as InMessage);
  });
}

export function useNode() {
  const workerRef = useRef<Worker | null>(null);
  const [ready, setReady] = useState(false);
  const [snapshot, setSnapshot] = useState<NodeSnapshot | null>(null);
  const [events, setEvents] = useState<JournalEvent[]>([]);
  const [lockedNotice, setLockedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [priceHistory, setPriceHistory] = useState<Record<string, number[]>>({});

  useEffect(() => {
    const w = new Worker(new URL('../worker/node.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = w;
    w.addEventListener('message', (ev: MessageEvent<OutMessage>) => {
      const m = ev.data;
      if (m.type === 'ready') setReady(true);
      else if (m.type === 'snapshot') {
        setSnapshot(m.snapshot);
        setPriceHistory((h) => {
          const out: Record<string, number[]> = {};
          for (const [s, t] of Object.entries(m.snapshot.tickers)) {
            const arr = [...(h[s] ?? []), Number(t.mid)];
            out[s] = arr.length > 240 ? arr.slice(arr.length - 240) : arr;
          }
          return out;
        });
      } else if (m.type === 'journalEvent') {
        setEvents((e) => [...e.slice(-499), m.event as JournalEvent]);
      } else if (m.type === 'locked') {
        setLockedNotice(m.reason);
      }
    });
    w.addEventListener('error', (e) => setError(e.message || 'worker error'));
    return () => w.terminate();
  }, []);

  const call = useCallback(<T extends InMessage['type']>(type: T, payload: Omit<Payload<T>, 'id' | 'type'> = {} as never, timeoutMs?: number) => {
    const w = workerRef.current;
    if (!w) return Promise.reject(new Error('worker not ready'));
    return callWorker(w, type, payload, timeoutMs) as Promise<Extract<OutMessage, { type: 'ok' }>['result'] & (T extends 'probe' ? ProbeResult : T extends 'runBacktest' ? BacktestResult & { benchmark: { t: number; equity: number }[] } : unknown)>;
  }, []);

  return { ready, snapshot, events, lockedNotice, clearLockedNotice: () => setLockedNotice(null), error, call, priceHistory };
}

export type NodeApi = ReturnType<typeof useNode>['call'];

// Convenience wrappers keep components readable and typed.
export const api = {
  probe: (call: NodeApi, venue: VenueId) => call('probe', { venue }) as Promise<ProbeResult>,
  saveCredentials: (call: NodeApi, venue: VenueId, credentials: Credentials, passphrase: string) => call('saveCredentials', { venue, credentials, passphrase }),
  unlock: (call: NodeApi, passphrase: string) => call('unlock', { passphrase }),
  lock: (call: NodeApi) => call('lock', {}),
  start: (call: NodeApi) => call('start', {}),
  stop: (call: NodeApi) => call('stop', {}),
  halt: (call: NodeApi) => call('halt', {}),
  resume: (call: NodeApi) => call('resume', {}),
  cancelAll: (call: NodeApi) => call('cancelAll', {}),
  setRisk: (call: NodeApi, limits: Partial<RiskLimits>) => call('setRisk', { limits }),
  addStrategy: (call: NodeApi, kind: StrategyKind, params: Record<string, unknown>) => call('addStrategy', { kind, params }),
  removeStrategy: (call: NodeApi, key: string) => call('removeStrategy', { key }),
  setStrategyRunning: (call: NodeApi, key: string, running: boolean) => call('setStrategyRunning', { key, running }),
  updateStrategyParams: (call: NodeApi, key: string, params: Record<string, unknown>) => call('updateStrategyParams', { key, params }),
  getJournal: (call: NodeApi, limit?: number) => call('getJournal', { limit }) as Promise<JournalEvent[]>,
  exportJournal: (call: NodeApi) => call('exportJournal', {}) as Promise<string>,
  clearJournal: (call: NodeApi) => call('clearJournal', {}),
  verifyJournal: (call: NodeApi) => call('verifyJournal', {}) as Promise<{ ok: boolean; brokenAt: number | null; events: number }>,
  loadCalibration: (call: NodeApi, venue: VenueId, kind: StrategyKind) => call('loadCalibration', { venue, kind }),
  setAutoLock: (call: NodeApi, minutes: number) => call('setAutoLock', { minutes }),
  hasVault: (call: NodeApi) => call('hasVault', {}) as Promise<boolean>,
  runBacktest: (
    call: NodeApi,
    o: { venue: VenueId; strategyKind: StrategyKind; params: Record<string, unknown>; symbols: string[]; intervalMs: number; initialQuote: string; slippageBps?: number },
  ) => call('runBacktest', { options: { ...o, symbols: o.symbols } }, 120_000) as Promise<BacktestResult & { benchmark: { t: number; equity: number }[] }>,
};
