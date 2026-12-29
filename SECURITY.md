# Security model

## What Xecution protects against

| Threat | Control |
|---|---|
| Credentials stolen from browser storage / backups | AES-256-GCM encryption under a PBKDF2-SHA256 key derived from your passphrase (310 000 iterations, 16-byte random salt, fresh 12-byte IV per blob). Only ciphertext is persisted. |
| Wrong passphrase silently decrypting garbage | An authenticated check value (`AES-GCM` tag) fails fast with "Wrong passphrase". |
| Tampering with ciphertext | GCM authentication fails; the vault cannot be opened. |
| Credentials leaking into the UI or logs | Decryption and signing happen only inside the Web Worker; the UI receives redacted snapshots. Journal events never include keys, secrets or signatures. |
| A key that can move funds out | Keys with withdrawal permission are refused at unlock (Binance `canWithdraw`, OKX `perm`). Read-only keys are refused for trading. |
| A bug placing absurd orders | Inline risk gate: per-order notional cap, fat-finger price band, inventory cap, order cooldown, minimum order size, unknown-order interlock. |
| Duplicate orders after a timeout | Orders are reconciled by client order id before any retry; `unknown` orders block new placements. |
| Runaway strategy | Halt after N consecutive venue rejections; daily drawdown kill switch; manual kill switch. |
| Node going silent with orders resting | Dead-man's switch: a disconnect longer than 15 s triggers cancel-all on reconnect and halts strategies. |
| Forgetting an unlocked tab | Auto-lock after a configurable idle period (default 30 minutes). |
| Editing history | The journal is a SHA-256 hash chain; `verify` detects modified or removed events. |

## What it cannot protect against

- **Malware or a compromised browser** running in the origin, browser extensions with page access, or someone with your unlocked device and passphrase. No web app can defend against these.
- **Phishing builds.** Only use the official deployment or a build you made yourself from source. Verify the URL.
- **Exchange-side risk.** Funds are held by the exchange; exchange insolvency, freezes or outages are outside this software's control.
- **Market risk.** Risk controls limit order size and daily loss; they cannot prevent losses.

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use GitHub's private "Report a vulnerability" feature (Security tab → Report a vulnerability) on this repository. You can expect an initial response within a few days.

## Practices

- Never enable withdrawal permission on a key used here.
- Use a dedicated sub-account / spot account with only the funds you intend to trade.
- Export your journal CSV regularly if you need it for accounting.
- Lock the node when you are not using it; the passphrase is the only thing protecting a copied browser profile.
