/**
 * Append-only, hash-chained journal (paper §9: immutable trade logs).
 *
 * Every event carries `prevHash` and `hash = SHA-256(prevHash ‖ seq ‖ ts ‖
 * type ‖ canonicalJson(payload))`. Any edit or deletion of an earlier event
 * breaks the chain, which `verify()` detects. The storage driver is
 * injectable: IndexedDB in the browser, memory in tests.
 */
import type { JournalEvent, JournalEventType } from './types';

export interface StorageDriver {
  append(events: JournalEvent<unknown>[]): Promise<void>;
  load(): Promise<JournalEvent<unknown>[]>;
  clear(): Promise<void>;
}

export class MemoryStorage implements StorageDriver {
  events: JournalEvent<unknown>[] = [];
  async append(events: JournalEvent<unknown>[]): Promise<void> {
    // Clone like a real (serialising) driver would, so later mutations cannot leak into storage.
    this.events.push(...events.map((e) => structuredClone(e)));
  }
  async load(): Promise<JournalEvent<unknown>[]> {
    return [...this.events];
  }
  async clear(): Promise<void> {
    this.events = [];
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const GENESIS = '0'.repeat(64);

export class Journal {
  private driver: StorageDriver;
  private cache: JournalEvent[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private now: () => number;

  constructor(driver: StorageDriver = new MemoryStorage(), now = () => Date.now()) {
    this.driver = driver;
    this.now = now;
  }

  async load(): Promise<JournalEvent[]> {
    this.cache = (await this.driver.load()) as JournalEvent[];
    return this.cache;
  }

  get events(): JournalEvent[] {
    return this.cache;
  }

  get lastSeq(): number {
    return this.cache.length ? this.cache[this.cache.length - 1]!.seq : 0;
  }

  /** Append an event. Resolves once persisted. Events are strictly ordered. */
  log(type: JournalEventType, payload: unknown = null): Promise<JournalEvent> {
    const run = async () => {
      const prev = this.cache[this.cache.length - 1];
      const seq = (prev?.seq ?? 0) + 1;
      const ts = this.now();
      const body = `${seq}|${ts}|${type}|${canonicalJson(payload)}`;
      const prevHash = prev?.hash ?? GENESIS;
      const hash = await sha256Hex(prevHash + body);
      const ev: JournalEvent = { seq, ts, type, payload, prevHash, hash };
      this.cache.push(ev);
      await this.driver.append([ev]);
      return ev;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p as Promise<JournalEvent>;
  }

  /** Re-compute the chain. Returns the first broken seq, or null when intact. */
  async verify(): Promise<{ ok: boolean; brokenAt: number | null; events: number }> {
    let prevHash = GENESIS;
    for (const ev of this.cache) {
      if (ev.prevHash !== prevHash) return { ok: false, brokenAt: ev.seq, events: this.cache.length };
      const body = `${ev.seq}|${ev.ts}|${ev.type}|${canonicalJson(ev.payload)}`;
      const h = await sha256Hex(ev.prevHash + body);
      if (h !== ev.hash) return { ok: false, brokenAt: ev.seq, events: this.cache.length };
      prevHash = ev.hash;
    }
    return { ok: true, brokenAt: null, events: this.cache.length };
  }

  async clear(): Promise<void> {
    this.cache = [];
    await this.driver.clear();
  }

  /** Flat CSV of orders and fills for accounting/tax reconciliation. */
  exportCsv(): string {
    const rows: string[] = ['seq,timestamp(ISO),type,kind,strategy,venue,symbol,side,price,qty,quote,fee,fee_asset,client_order_id,status,detail'];
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    for (const ev of this.cache) {
      const p = ev.payload as Record<string, unknown> | null;
      if (!p) continue;
      if (ev.type === 'FILL') {
        const f = p.fill as Record<string, string>;
        rows.push([ev.seq, new Date(ev.ts).toISOString(), ev.type, 'fill', String(p['strategyId'] ?? ''), f.venue, f.symbol, f.side, f.price, f.qty, f.quoteQty, f.fee, f.feeAsset, f.clientOrderId, '', ''].map(esc).join(','));
      } else if (ev.type === 'ORDER_ACK' || ev.type === 'ORDER_REJECT' || ev.type === 'ORDER_CANCEL') {
        const o = p.order as Record<string, string>;
        rows.push([ev.seq, new Date(ev.ts).toISOString(), ev.type, 'order', o.strategyId, o.venue, o.symbol, o.side, o.price ?? '', o.qty ?? '', o.quoteQty ?? '', '', '', o.clientOrderId, o.status, o.error ?? ''].map(esc).join(','));
      }
    }
    return rows.join('\n');
  }
}
