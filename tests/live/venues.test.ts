/**
 * Live venue smoke tests — PUBLIC endpoints only, no credentials.
 * Skipped unless LIVE_TESTS=1. CI runs them with continue-on-error because
 * exchanges occasionally rate-limit or block datacenter IPs.
 */
import { describe, it, expect } from 'vitest';
import { BinanceAdapter } from '../../src/exchanges/binance/adapter';
import { OkxAdapter } from '../../src/exchanges/okx/adapter';
import type { MarketEvent } from '../../src/core/types';

const live = process.env.LIVE_TESTS === '1';
const d = live ? describe : describe.skip;

d('live: Binance public', () => {
  it('probes and loads instruments', async () => {
    const a = new BinanceAdapter();
    const p = await a.probe();
    expect(p.checks.find((c) => c.check === 'rest')?.ok).toBe(true);
    expect(p.checks.find((c) => c.check === 'websocket')?.ok).toBe(true);
    const [inst] = await a.loadInstruments(['BTCUSDT']);
    expect(inst?.minNotional).toBe('5.00000000');
    expect(inst?.tickSize).toBe('0.01000000');
    expect(Math.abs(p.clockOffsetMs)).toBeLessThan(5000);
    await a.disconnect();
  });

  it('fetches daily klines', async () => {
    const a = new BinanceAdapter();
    const c = await a.fetchCandles('BTCUSDT', '1d', 50);
    expect(c.length).toBe(50);
    expect(c.every((x) => x.h >= Math.max(x.o, x.c) && x.l <= Math.min(x.o, x.c))).toBe(true);
    for (let i = 1; i < c.length; i++) expect(c[i]!.t - c[i - 1]!.t).toBe(86_400_000);
    await a.disconnect();
  });

  it('streams bookTicker and builds a gap-free book from REST snapshot + diffs', async () => {
    const a = new BinanceAdapter();
    const events: MarketEvent[] = [];
    await a.watchMarket(['BTCUSDT'], (ev) => events.push(ev));
    // Wait for tickers.
    await expect.poll(() => events.filter((e) => e.kind === 'ticker').length, { timeout: 10_000 }).toBeGreaterThan(3);
    const t = events.find((e) => e.kind === 'ticker');
    expect(t && Number(t.ticker.bid) < Number(t.ticker.ask)).toBe(true);
    // Wait for book events (emitted after snapshot + diffs apply).
    await expect.poll(() => events.filter((e) => e.kind === 'book').length, { timeout: 15_000 }).toBeGreaterThan(2);
    const book = events.filter((e) => e.kind === 'book').at(-1);
    if (book && book.kind === 'book') {
      expect(book.bids.length).toBeGreaterThan(5);
      expect(book.asks.length).toBeGreaterThan(5);
      // Best bid must sit just below best ask.
      expect(Number(book.bids[0]![0])).toBeLessThan(Number(book.asks[0]![0]));
      // Sorted correctly.
      for (let i = 1; i < 5; i++) {
        expect(Number(book.bids[i]![0])).toBeLessThan(Number(book.bids[i - 1]![0]));
        expect(Number(book.asks[i]![0])).toBeGreaterThan(Number(book.asks[i - 1]![0]));
      }
    }
    await a.disconnect();
  }, 40_000);
});

d('live: OKX public', () => {
  it('probes and loads instruments', async () => {
    const a = new OkxAdapter();
    const p = await a.probe();
    expect(p.checks.find((c) => c.check === 'cors')?.ok).toBe(true);
    expect(p.checks.find((c) => c.check === 'websocket')?.ok).toBe(true);
    const [inst] = await a.loadInstruments(['BTC-USDT']);
    expect(inst?.symbol).toBe('BTC-USDT');
    expect(inst?.minQty).toBeTruthy();
    await a.disconnect();
  });

  it('fetches candles newest-last', async () => {
    const a = new OkxAdapter();
    const c = await a.fetchCandles('BTC-USDT', '1d', 30);
    expect(c.length).toBe(30);
    for (let i = 1; i < c.length; i++) expect(c[i]!.t).toBeGreaterThan(c[i - 1]!.t);
    await a.disconnect();
  });

  it('streams tickers and books5', async () => {
    const a = new OkxAdapter();
    const events: MarketEvent[] = [];
    await a.watchMarket(['BTC-USDT'], (ev) => events.push(ev));
    await expect.poll(() => events.filter((e) => e.kind === 'ticker').length, { timeout: 10_000 }).toBeGreaterThan(1);
    await expect.poll(() => events.filter((e) => e.kind === 'book').length, { timeout: 10_000 }).toBeGreaterThan(1);
    const book = events.filter((e) => e.kind === 'book').at(-1);
    if (book && book.kind === 'book') expect(Number(book.bids[0]![0])).toBeLessThan(Number(book.asks[0]![0]));
    await a.disconnect();
  }, 30_000);
});
