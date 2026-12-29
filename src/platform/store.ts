/**
 * Tiny key-value persistence. IndexedDB in the browser, memory elsewhere
 * (tests, Node). Values are structured-cloned by the driver, so store plain
 * objects/arrays/strings only.
 */
import type { JournalEvent } from '../core/types';
import type { StorageDriver } from '../core/journal';

export interface KvStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export class MemoryKv implements KvStore {
  private map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.map.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async keys(): Promise<string[]> {
    return [...this.map.keys()];
  }
}

export class IdbKv implements KvStore {
  private db: IDBDatabase;
  constructor(db: IDBDatabase) {
    this.db = db;
  }
  private tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction('kv', mode);
      const req = run(t.objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      t.onerror = () => reject(t.error);
    });
  }
  async get<T>(key: string): Promise<T | undefined> {
    const v = await this.tx<T | undefined>('readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
    return v;
  }
  async set<T>(key: string, value: T): Promise<void> {
    await this.tx<IDBValidKey>('readwrite', (s) => s.put(value, key));
  }
  async delete(key: string): Promise<void> {
    await this.tx<undefined>('readwrite', (s) => s.delete(key));
  }
  async keys(): Promise<string[]> {
    return await this.tx<string[]>('readonly', (s) => s.getAllKeys() as IDBRequest<string[]>);
  }
}

/** IndexedDB-backed storage driver for the journal. */
export class IdbJournalStorage implements StorageDriver {
  private db: IDBDatabase;
  constructor(db: IDBDatabase) {
    this.db = db;
  }
  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction('journal', mode);
      const req = fn(t.objectStore('journal'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async append(events: JournalEvent<unknown>[]): Promise<void> {
    await this.run('readwrite', (s) => {
      for (const e of events) s.add(e);
      return s.count();
    });
  }
  async load(): Promise<JournalEvent<unknown>[]> {
    const rows = await this.run('readonly', (s) => s.getAll() as IDBRequest<JournalEvent<unknown>[]>);
    return rows.sort((a, b) => a.seq - b.seq);
  }
  async clear(): Promise<void> {
    await this.run('readwrite', (s) => s.clear());
  }
}

export function openDb(name = 'xecution', version = 1): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('journal')) db.createObjectStore('journal', { autoIncrement: true });
      if (!db.objectStoreNames.contains('vault')) db.createObjectStore('vault');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
