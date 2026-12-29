# Market data

Daily and hourly candles recorded nightly by `.github/workflows/nightly.yml` (cold path, Milestone 1 of the paper). Each file is `{ venue, symbol, interval, fetchedAt, candles: [[t, o, h, l, c, v], ...] }` with `t` in ms since epoch. Regenerate locally with `npm run data:fetch`.
