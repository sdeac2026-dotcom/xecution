# Xecution — browser-native crypto execution node

**Trade spot crypto on Binance and OKX from a web page. No server. No custody. API keys never leave your device.**

Xecution is an open-source execution engine that runs entirely in your browser: the browser tab *is* the trading node. It connects straight to the exchange, mirrors the order book, runs fee-aware strategies through an inline risk gate and a disciplined order management system, and journals every action in a tamper-evident log. A nightly GitHub Action (free on public repos) records candles, re-validates every strategy out-of-sample and publishes the verdicts the app shows you.

> **Not financial advice. Nothing here guarantees profit.** Crypto assets are volatile and you can lose your entire investment. Strategies are tools with costs; the app shows you those costs and the evidence before you switch anything on.

---

## Why this exists

The accompanying *Execution Engine Technical Architecture & Strategy Paper* specifies an institutional low-latency engine: Rust hot paths, colocation, microseconds. That is the right design for a firm racing other firms. It is not what a person with a phone, a browser and a small account needs.

What the paper *also* says is that independent engineers do not win by out-spending market makers — they win with **disciplined infrastructure** (state-machine rigour, multi-venue normalisation, risk controls) applied to strategies that do not need to be fastest. Xecution takes exactly that part and maps it onto infrastructure everyone already has:

| Paper | Xecution |
|---|---|
| Compiled hot path (Rust/C++), cold path (Python research) | TypeScript hot path in a **Web Worker** (UI jank cannot delay execution); **GitHub Actions** as the free cold path |
| Market data gateway → normalised `MarketEvent` | Binance `bookTicker` + `depth@100ms` with REST snapshots · OKX `tickers` + `books5` |
| L2 order book mirror with sequence validation | `core/book.ts` — Binance `U`/`u` diff protocol, OKX `prevSeqId`/`seqId`, resync on any gap |
| Microprice & order-book imbalance signals | `OrderBook.microprice()`, `OrderBook.obi()` |
| Inline pre-trade risk gate (§6) | `core/risk.ts` — notional cap, fat-finger band, inventory cap, daily drawdown kill switch, cooldown, unknown-order interlock |
| OMS hygiene (§3): idempotent client ids, query-before-retry, cancel-priority rate bands, dead-man's switch | `core/oms.ts`, `core/ratelimit.ts`, disconnect → cancel-all on reconnect |
| Ed25519 keys preferred | Binance Ed25519 sessions (push fills) where the browser supports them; HMAC-SHA256 everywhere as fallback |
| Segregated capital: trade-only keys, withdrawals disabled | Enforced — keys with withdrawal permission are **refused at unlock** |
| Immutable trade logs (§9) | Hash-chained journal in IndexedDB, CSV export |
| Observability (§8): latency, markouts, fee drag, exceptions | `core/metrics.ts`, shown on the Dashboard |
| Milestone 1 recorder · Milestone 2 simulator · Milestone 3 dry-run · Milestone 4 micro-capital launch | Nightly data recorder · deterministic backtester + walk-forward · venue pre-flight + OKX demo keys · **designed for $20-scale accounts** |

What is deliberately **not** implemented: colocation, sub-millisecond strategies (lead-lag, liquidation cascades, market making, keeper bots), futures/perpetuals, leverage. Those need infrastructure and capital a browser node does not have, and the strategies above are the honest subset that works without them.

---

## Architecture

```
            ┌──────────────────────── your browser ────────────────────────┐
            │                                                                 │
  UI thread │  React dashboard  ── redacted snapshots / journal events ──┐  │
  (no keys) │                                                       │         │
            │ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ trust boundary ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─  │
            │                                                       ▼         │
  Worker    │  ┌─────────── ExecutionNode ───────────────────────────────────┐  │
  (keys)    │  │ market data gateway → book mirror → strategies → RISK GATE │  │
            │  │                                              → OMS → venue  │  │
            │  │   reconciliation loop · dead-man's switch · kill switch     │  │
            │  │   journal (hash chain) · metrics (latency, markouts, fees) │  │
            │  └─────────────────────────────────────────────────────────────┘  │
            │         │ AES-GCM vault (PBKDF2 passphrase)  │                    │
            └─────────┼─────────────────────────────────────┼────────────────────┘
                      │ REST (public data, OKX orders)      │ WebSocket
                      ▼                                    ▼
               Binance / OKX                    Binance WS order-entry API

  GitHub Actions (cold path, free on public repos)
   nightly: fetch candles → walk-forward validation → publish calibration → redeploy
```

**Binance orders go through its WebSocket API, not REST.** Binance's CORS policy does not allow browsers to send the signed headers REST needs, but WebSockets are not subject to CORS preflights. The app's pre-flight verifies this live from your browser. OKX reflects the browser origin and allows all headers, so its REST and WebSocket APIs both work directly.

---

## Quick start

### Use the hosted app

Open the GitHub Pages URL of this repository. Everything runs locally in your browser; the host only serves static files.

### Run it locally

```bash
npm install
npm run dev          # http://localhost:5173/xecution/
```

### Connect an exchange

1. **Pre-flight** — *Connect* tab → choose venue → *Run pre-flight*. It checks REST reachability, clock drift, browser CORS permission, the order-entry WebSocket and instrument loading, with timings.
2. **Create an API key on the exchange with trading permission only.** Never enable withdrawals. Xecution refuses keys that can withdraw.
   - **OKX** (recommended for small accounts): sub-dollar minimum order sizes. Trading keys not bound to an IP expire after 14 days of inactivity — re-create when needed. OKX also offers a *demo trading* key (simulated environment) that you can use to verify your setup end to end before funding; demo orders are not real trades.
   - **Binance Spot**: ≈ 5 USDT minimum per order. HMAC keys work everywhere; Ed25519 keys additionally get push fills on browsers that support Ed25519 in WebCrypto.
3. **Save the key** with a passphrase (≥ 8 characters). It is encrypted with AES-256-GCM under a PBKDF2-SHA256 key (310 000 iterations) and stored in IndexedDB on this device.
4. **Unlock**. The node verifies permissions with the venue, loads instrument metadata and balances.
5. **Add a strategy** under *Strategies*. The feasibility panel checks your settings against the venue's minimum order sizes and your balance; the calibration panel shows last night's out-of-sample verdict.
6. **Start the node** from the Dashboard. Keep the tab open while strategies run.

Funding is done on the exchange itself (bank transfer, card, P2P or whatever rails your venue offers in your country); Xecution never touches fiat and never holds funds.

### Deploy your own copy

Fork the repository, then *Settings → Pages → Source: GitHub Actions*. The included workflows build and deploy on every push to `main`. If your repository is not named `xecution`, set `BASE_PATH` to `/<repo>/` in the deploy workflow (or `/` for a user site).

---

## Strategies

All strategies are **spot only**, fee-aware, respect venue minimum order sizes, and are deterministic — the same code runs live and in the backtester. Strategies emit *intents*; nothing reaches the exchange without passing the risk gate.

| Strategy | What it does | Cost profile | Suits |
|---|---|---|---|
| **Recurring Buy + Take-Profit** | Buys a fixed amount on a schedule; sells each lot once it is in profit after fees; pauses after `maxLots` open lots | taker both sides | accumulating in flat/rising markets |
| **Spot Grid** | Post-only buys below mid, paired sells one level above each fill; geometric spacing | maker both sides | sideways markets |
| **Momentum Rotation** | Holds the strongest asset of a basket by risk-adjusted momentum; steps aside to cash when nothing trends; hysteresis limits switching | taker, only on switches | trending markets |
| **Threshold Rebalance** | Keeps fixed weights; trades only when drift exceeds a threshold | taker, infrequent | long-term baskets |

### The honest part: fees at small size

A round trip costs roughly `2 × taker fee` (≈ 0.2 % on Binance, ≈ 0.2 % on OKX at base tier) before slippage. On a 20 USDT account that is ≈ 0.04 USDT per round trip — small in absolute terms, but a strategy trading twice a week pays ≈ 0.35 USDT/month in fees, which must be earned back before any profit. The *Reality check* panel computes this for your capital and turnover.

The nightly calibration applies a strict bar: a parameter set is **recommended** only if its out-of-sample Sharpe is ≥ 0.5 with at least 4 trades, positive return that survives doubled slippage, and fees below gross profit. Many nights nothing passes. That is the system working, not failing.

---

## Security model

- **Keys never leave your device.** Signing happens in the worker; orders go directly to the exchange. There is no backend, telemetry or analytics.
- **At rest:** AES-256-GCM, per-blob random IV, PBKDF2-SHA256 (310 000 iterations). A wrong passphrase is detected via an authenticated check value.
- **In memory:** plaintext exists only inside the worker while unlocked; auto-lock after inactivity (default 30 min).
- **Permission policy:** keys with withdrawal permission are refused; read-only keys are refused for trading.
- **Runtime safety:** every order passes the risk gate; a timed-out order is reconciled by client order id before anything is retried; a disconnect longer than 15 s cancels resting orders on reconnect (dead-man's switch); the kill switch cancels everything and halts strategies until you resume manually.

See [SECURITY.md](SECURITY.md) for the threat model and what this design *cannot* protect against.

---

## Development

```bash
npm run typecheck   # strict TypeScript
npm test            # 78 unit + integration tests (no network)
npm run test:live   # public venue smoke tests (LIVE_TESTS=1)
npm run build       # production bundle → dist/
npm run data:fetch  # record candles into data/candles
npm run calibrate   # walk-forward validation → public/calibration/*.json
```

Layout:

```
src/core        decimal, book, signals, risk, oms, ratelimit, journal, metrics, engine (ExecutionNode)
src/exchanges   venue adapters (binance, okx), transport (http + JsonWsClient), permission policy
src/strategies  dca, grid, momentum, rebalance (+ registry with venue-aware defaults)
src/backtest    deterministic simulator, walk-forward validation
src/crypto      passphrase vault
src/platform    IndexedDB key-value + journal storage
src/worker      the trust boundary: unlocks, signs, runs the node
src/ui          React dashboard
scripts         cold path: fetch-candles, calibrate
tests           unit, integration (fake venue), live smoke
.github         ci, deploy, nightly workflows
```

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please open an issue before large changes.

## Limitations

- The node is a browser tab: closing it, sleeping the device or throttling in the background stops execution. Browsers throttle hidden tabs; keep Xecution visible while it runs.
- Backtests use OHLC candles with conservative fills; they do not model queue position, partial fills or intra-bar paths.
- Two venues, spot only, no leverage. A new venue is added by implementing the `ExchangeAdapter` interface (one adapter per venue) — **and only if the venue can be reached from a browser**: signed REST that CORS-blocks browsers is usable only when the venue also offers WebSocket order entry (as Binance does); a venue that blocks every browser transport cannot be traded by a no-server node at all, because a relay would have to hold your keys — which this design refuses. The *Connect* pre-flight decides this per venue, live, before you create any key.
- Venue availability and regulations differ by country. You are responsible for using venues that are legal where you live and for your own taxes.

## License

MIT — see [LICENSE](LICENSE). This software is provided "as is", without warranty of any kind. See [DISCLAIMER.md](DISCLAIMER.md).
