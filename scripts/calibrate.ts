/**
 * Nightly calibration (cold path; paper Milestone 2).
 *
 * Reads the candles recorded by `fetch-candles.ts`, runs a walk-forward
 * validation for every strategy on each venue and writes
 * `public/calibration/<venue>.json`. The UI reads these files and shows the
 * verdict next to each strategy.
 *
 *   npm run calibrate
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Candle, Instrument, VenueId } from '../src/core/types';
import { walkForward, calibrationJson } from '../src/backtest/walkforward';
import type { StrategyKind } from '../src/strategies';
import { BinanceAdapter } from '../src/exchanges/binance/adapter';
import { OkxAdapter } from '../src/exchanges/okx/adapter';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'candles');
const OUT = join(ROOT, 'public', 'calibration');
const INITIAL = '20';

type VenueCfg = { symbols: string[]; btc: string; basket: string; weights: string[] };
const VENUES: Record<VenueId, VenueCfg> = {
  okx: { symbols: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT'], btc: 'BTC-USDT', basket: 'BTC-USDT,ETH-USDT,SOL-USDT', weights: ['BTC-USDT:50,ETH-USDT:50', 'BTC-USDT:34,ETH-USDT:33,SOL-USDT:33'] },
  binance: { symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], btc: 'BTCUSDT', basket: 'BTCUSDT,ETHUSDT,SOLUSDT', weights: ['BTCUSDT:50,ETHUSDT:50', 'BTCUSDT:34,ETHUSDT:33,SOLUSDT:33'] },
};

function load(venue: VenueId, symbol: string): Candle[] | null {
  const file = join(DATA, venue, symbol, '1d.json');
  if (!existsSync(file)) return null;
  const f = JSON.parse(readFileSync(file, 'utf8')) as { candles: number[][] };
  return f.candles.map(([t, o, h, l, c, v]) => ({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! }));
}

/** Conservative instrument defaults used when the venue API is unreachable or omits a symbol. */
function fallbackInstruments(venue: VenueId, symbols: string[]): Record<string, Instrument> {
  const map: Record<string, Instrument> = {};
  for (const s of symbols) {
    map[s] = { venue, symbol: s, base: s.split(/[-/]/)[0]!, quote: 'USDT', tickSize: '0.01', stepSize: '0.000001', minQty: '0.000001', minNotional: venue === 'binance' ? '5' : '0', makerFee: '0.001', takerFee: '0.001' };
  }
  return map;
}

async function instruments(venue: VenueId, symbols: string[]): Promise<Record<string, Instrument>> {
  const adapter = venue === 'okx' ? new OkxAdapter() : new BinanceAdapter();
  const list = await adapter.loadInstruments(symbols);
  // Make sure every requested symbol exists even if the venue listing changed.
  const map = fallbackInstruments(venue, symbols);
  for (const i of list) map[i.symbol] = i;
  return map;
}

function grids(venue: VenueId): Record<StrategyKind, Record<string, unknown[]>> {
  const c = VENUES[venue];
  return {
    dca: { symbol: [c.btc], quoteQty: venue === 'binance' ? ['5'] : ['1', '2'], everyHours: [24, 72], takeProfitPct: [2, 3, 5], maxLots: [5] },
    grid: { symbol: [c.btc], rangePct: [8, 15, 25], levels: venue === 'binance' ? [3, 4] : [4, 8, 12], capitalQuote: [INITIAL] },
    momentum: { basket: [c.basket], lookbackDays: [14, 30, 60, 90], rebalanceHours: [24], allocPct: [95], driftThresholdPct: [10], minScore: [0, 0.3], switchMarginPct: [0, 25, 50] },
    rebalance: { weights: c.weights, thresholdPct: [5, 10, 20], checkHours: [24] },
  };
}

const SYMBOL_KEYS = new Set(['symbol', 'basket', 'weights']);

/** A grid value is usable when every venue symbol it mentions has candle data. */
function referencesAvailableSymbols(value: unknown, available: string[]): boolean {
  if (typeof value !== 'string') return true;
  const parts = value.split(',').map((p) => p.split(':')[0]!.trim()).filter(Boolean);
  return parts.length === 0 || parts.every((p) => available.includes(p));
}

async function main(): Promise<void> {
  const summary: string[] = [];
  for (const venue of ['okx', 'binance'] as VenueId[]) {
    const cfg = VENUES[venue];
    const candles: Record<string, Candle[]> = {};
    for (const s of cfg.symbols) {
      const c = load(venue, s);
      if (c && c.length > 200) candles[s] = c;
    }
    const available = Object.keys(candles);
    if (!available.length) {
      summary.push(`${venue}: no candle data, skipped`);
      continue;
    }
    let insts: Record<string, Instrument>;
    try {
      insts = await instruments(venue, available);
    } catch (err) {
      // Venue API unreachable from here (e.g. Binance geo-blocks GitHub runners).
      // Candles are local; conservative defaults keep calibration going.
      summary.push(`${venue}: instruments unavailable (${err instanceof Error ? err.message : String(err)}) — using defaults`);
      insts = fallbackInstruments(venue, available);
    }
    mkdirSync(OUT, { recursive: true });
    for (const kind of Object.keys(grids(venue)) as StrategyKind[]) {
      const grid = grids(venue)[kind]!;
      // Drop grid entries that reference symbols we have no candle data for.
      const usable = Object.fromEntries(Object.entries(grid).map(([k, v]) => [k, SYMBOL_KEYS.has(k) ? v.filter((x) => referencesAvailableSymbols(x, available)) : v]));
      if (Object.values(usable).some((v) => !v.length)) {
        summary.push(`${venue}/${kind}: skipped (no usable symbols)`);
        continue;
      }
      try {
        const report = walkForward({ venue, strategyKind: kind, grid: usable, candles, intervalMs: 86_400_000, initialQuote: INITIAL, instruments: insts }, { trainFrac: 0.6, minTrades: 4, minSharpe: 0.5 });
        const json = calibrationJson(report, candles, INITIAL, insts[available[0]!]?.takerFee ?? '0.001');
        writeFileSync(join(OUT, `${venue}-${kind}.json`), JSON.stringify(json, null, 2));
        summary.push(`${venue}/${kind}: ${report.best ? 'RECOMMENDED ' + JSON.stringify(report.best.params) : `no candidate passed (best OOS Sharpe ${report.all[0]?.oos.sharpe.toFixed(2) ?? 'n/a'})`} over ${report.window.bars} bars`);
      } catch (err) {
        summary.push(`${venue}/${kind}: failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  console.log(summary.join('\n'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
