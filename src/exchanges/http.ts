/**
 * Transport primitives shared by the venue adapters: a timeout-aware JSON
 * fetch and a resilient JSON request/response WebSocket client with backoff
 * reconnects. Both work unchanged in the browser and in Node (global fetch
 * and WebSocket).
 */
import { sleep } from '../core/ratelimit';

export interface HttpResult<T> {
  status: number;
  json: T;
  headers: Headers;
  ms: number;
}

export class HttpError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export async function httpJson<T>(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}): Promise<HttpResult<T>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 10_000);
  const started = performance.now();
  try {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      signal: ctrl.signal,
      // Never send cookies/credentials to an exchange.
      credentials: 'omit',
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json: json as T, headers: res.headers, ms: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

export type WsMessage = string | ArrayBuffer | Uint8Array;

export interface WsClientOptions {
  url: string;
  name: string;
  /** Base backoff after a drop (ms). Doubles each failure up to `maxBackoffMs`. */
  backoffMs?: number;
  maxBackoffMs?: number;
  pingIntervalMs?: number;
  /** Ping payload; when a string, sent as text. */
  ping?: () => string | undefined;
  /** Called for every parsed frame that is not a response to a pending request. */
  onEvent?: (msg: Record<string, unknown>) => void;
  onState?: (state: 'open' | 'closed' | 'reconnected') => void;
}

/**
 * JSON-over-WebSocket client with pending-request tracking and reconnects.
 * Requests sent while disconnected wait for the next successful connection.
 */
export class JsonWsClient {
  readonly url: string;
  readonly name: string;
  private opts: WsClientOptions;
  private ws: WebSocket | null = null;
  private pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 1;
  private backoff: number;
  private everConnected = false;
  private intentionallyClosed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private connecting: Promise<void> | null = null;
  /** Monotonic count of reconnects (metrics). */
  reconnects = 0;
  messagesReceived = 0;

  constructor(opts: WsClientOptions) {
    this.url = opts.url;
    this.name = opts.name;
    this.opts = { backoffMs: 500, maxBackoffMs: 15_000, pingIntervalMs: 0, ...opts };
    this.backoff = this.opts.backoffMs!;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Connect if needed. Resolves once open (or rejects on the first failed attempt). */
  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.intentionallyClosed = false;
    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      try {
        const ws = new WebSocket(this.url);
        this.ws = ws;
        ws.onopen = () => {
          settled = true;
          this.connecting = null;
          this.backoff = this.opts.backoffMs!;
          if (this.everConnected) {
            this.reconnects++;
            this.opts.onState?.('reconnected');
          } else {
            this.opts.onState?.('open');
          }
          this.everConnected = true;
          this.startPing();
          resolve();
        };
        ws.onmessage = (ev: MessageEvent<WsMessage>) => this.handleMessage(ev.data);
        ws.onerror = () => {
          /* onclose follows; nothing to do */
        };
        ws.onclose = () => {
          this.connecting = null;
          this.stopPing();
          if (this.ws === ws) this.ws = null;
          this.failPending(new Error(`${this.name}: connection closed`));
          this.opts.onState?.('closed');
          if (!settled) {
            settled = true;
            reject(new Error(`${this.name}: connection failed`));
          }
          if (!this.intentionallyClosed) this.scheduleReconnect();
        };
      } catch (err) {
        this.connecting = null;
        if (!settled) {
          settled = true;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    return this.connecting;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const wait = this.backoff + Math.random() * this.backoff * 0.3;
    this.backoff = Math.min(this.opts.maxBackoffMs!, this.backoff * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => undefined);
    }, wait);
  }

  private startPing(): void {
    this.stopPing();
    if (!this.opts.ping || !this.opts.pingIntervalMs) return;
    this.pingTimer = setInterval(() => {
      const payload = this.opts.ping!();
      if (payload !== undefined && this.connected) {
        try {
          this.ws!.send(payload);
        } catch {
          /* ignore */
        }
      }
    }, this.opts.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private handleMessage(data: WsMessage): void {
    this.messagesReceived++;
    let msg: Record<string, unknown>;
    try {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const id = msg['id'];
    if (id !== undefined && id !== null && typeof id !== 'object') {
      const p = this.pending.get(String(id));
      if (p) {
        this.pending.delete(String(id));
        clearTimeout(p.timer);
        p.resolve(msg);
        return;
      }
    }
    this.opts.onEvent?.(msg);
  }

  /**
   * Send a request and await the matching response frame. Frames with
   * `status` (Binance) are rejected when status >= 400. Frames with `event:
   * "error"` (OKX) are rejected too.
   */
  request(payload: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const run = async () => {
      await this.connect();
      const id = payload['id'] ?? this.nextId++;
      const frame: Record<string, unknown> = { id, ...payload };
      const ws = this.ws!;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(String(id));
          reject(new Error(`${this.name}: request ${String(frame['method'] ?? frame['op'] ?? id)} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.pending.set(String(id), { resolve, reject, timer });
        ws.send(JSON.stringify(frame));
      });
    };
    return run().then((msg) => {
      const status = msg['status'];
      if (typeof status === 'number' && status >= 400) {
        const err = new Error(`${this.name}: ${JSON.stringify(msg['error'] ?? msg)}`);
        (err as Error & { status: number }).status = status;
        throw err;
      }
      if (msg['event'] === 'error') {
        throw new Error(`${this.name}: ${String(msg['msg'] ?? 'error')} (${String(msg['code'] ?? '')})`);
      }
      return msg;
    });
  }

  /** Fire-and-forget frame (subscriptions, pings). */
  send(frame: Record<string, unknown>): void {
    if (!this.connected) return;
    this.ws!.send(typeof frame === 'string' ? (frame as unknown as string) : JSON.stringify(frame));
  }

  private failPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  async close(): Promise<void> {
    this.intentionallyClosed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopPing();
    const ws = this.ws;
    this.ws = null;
    this.failPending(new Error(`${this.name}: closed by client`));
    if (ws && ws.readyState < WebSocket.CLOSING) {
      await new Promise<void>((resolve) => {
        ws.onclose = () => resolve();
        ws.close();
        setTimeout(resolve, 1500);
      });
    }
  }

  /** Replace the event handler (used when subscriptions change on a live socket). */
  setEventHandler(fn: (msg: Record<string, unknown>) => void): void {
    this.opts.onEvent = fn;
  }

  /** Wait until connected (connecting first if necessary), up to `timeoutMs`. */
  async ensureConnected(timeoutMs = 10_000): Promise<void> {
    const start = Date.now();
    while (!this.connected) {
      try {
        await this.connect();
        return;
      } catch {
        if (Date.now() - start > timeoutMs) throw new Error(`${this.name}: not connected`);
        await sleep(Math.min(500, timeoutMs));
      }
    }
  }
}

export { sleep };
