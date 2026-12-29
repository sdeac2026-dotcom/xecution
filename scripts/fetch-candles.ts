/**
 * Cold-path data recorder (paper, Milestone 1 — "Market Data Recorder"),
 * mapped onto free GitHub Actions minutes.
 *
 * Fetches spot candles from venue public APIs and merges them into
 * `data/candles/<venue>/<symbol>/<interval>.json`. Run nightly by
 * `.github/workflows/nightly.yml`; committed to the repo so the open-source
 * dataset grows over time.
 *
 *   npm run data:fetch                 # defaults
 *   npm run data:fetch -- --venue okx  # one venue
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type CandleRow = [number, number, number, number, number, number];
interface CandleFile {
  venue: string;
  symbol: string;
  interval: string;
  fetchedAt: string;
  candles: CandleRow[];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'candles');

export const UNIVERSE: Record<string, { symbols: string[]; intervals: string[] }> = {
  binance: { symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'], intervals: ['1h', '1d'] },
  okx: { symbols: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT', 'BNB-USDT', 'XRP-USDT'], intervals: ['1H', '1D'] },
};

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const onlyVenue = flag('venue');
const bars = Number(flag('bars') ?? 1000);

async function getJson<T>(url: string, tries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

async function binanceCandles(symbol: string, interval: string, limit: number): Promise<CandleRow[]> {
  const out: CandleRow[] = [];
  let endTime: number | undefined;
  while (out.length < limit) {
    const n = Math.min(1000, limit - out.length);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${n}${endTime ? `&endTime=${endTime}` : ''}`;
    const data = (await getJson<(string | number)[][]>(url)) as (string | number)[][];
    if (!data.length) break;
    const rows = data.map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4]), Number(k[5])] as CandleRow);
    out.unshift(...rows);
    endTime = Number(data[0]![0]) - 1;
    if (data.length < n) break;
  }
  return out.slice(-limit);
}

async function okxCandles(symbol: string, interval: string, limit: number): Promise<CandleRow[]> {
  const out: CandleRow[] = [];
  let after: string | undefined;
  while (out.length < limit) {
    const n = Math.min(100, limit - out.length);
    const url = `https://www.okx.com/api/v5/market/history-candles?instId=${symbol}&bar=${interval}&limit=${n}${after ? `&after=${after}` : ''}`;
    const data = await getJson<{ code: string; data: string[][] }>(url);
    if (data.code !== '0' || !data.data.length) break;
    const rows = data.data.map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4]), Number(k[5])] as CandleRow);
    out.unshift(...rows);
    after = data.data[data.data.length - 1]![0]!;
    if (data.data.length < n) break;
  }
  return out.slice(-limit);
}

function merge(existing: CandleFile | undefined, rows: CandleRow[]): CandleRow[] {
  const map = new Map<number, CandleRow>();
  for (const r of existing?.candles ?? []) map.set(r[0], r);
  for (const r of rows) map.set(r[0], r);
  return [...map.values()].sort((a, b) => a[0] - b[0]);
}

async function main(): Promise<void> {
  for (const [venue, cfg] of Object.entries(UNIVERSE)) {
    if (onlyVenue && venue !== onlyVenue) continue;
    try {
      for (const symbol of cfg.symbols) {
        for (const interval of cfg.intervals) {
          const rows = venue === 'binance' ? await binanceCandles(symbol, interval, bars) : await okxCandles(symbol, interval, bars);
          const file = join(OUT, venue, symbol, `${interval.toLowerCase()}.json`);
          const existing = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as CandleFile) : undefined;
          const candles = merge(existing, rows);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, JSON.stringify({ venue, symbol, interval, fetchedAt: new Date().toISOString(), candles } satisfies CandleFile));
          console.log(`${venue} ${symbol} ${interval}: ${candles.length} candles (${rows.length} fetched)`);
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } catch (err) {
      // A venue can be unreachable from where this runs — e.g. Binance
      // geo-blocks GitHub-hosted runners (HTTP 451). Keep existing data and
      // continue with the other venues so the nightly calibration stays green.
      console.warn(`${venue}: fetch failed — ${err instanceof Error ? err.message : String(err)}; venue skipped, existing data kept`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
