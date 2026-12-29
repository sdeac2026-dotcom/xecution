# Contributing

Thanks for helping. A few ground rules keep this project trustworthy:

1. **Open an issue first** for anything larger than a small fix. Describe the behaviour, the venue and the risk implications.
2. **Never weaken a safety control without discussion.** The risk gate, permission policy, query-before-retry and dead-man's switch exist for reasons documented in the code.
3. **Tests are mandatory.** `npm run typecheck && npm test` must pass. New strategies need unit tests and a backtest test; new adapters need their signing functions tested against official vectors.
4. **No secrets, ever.** Do not commit API keys, even test keys. Do not add analytics or telemetry of any kind — the "no backend" property is a feature users rely on.
5. **Honesty in UI copy and docs.** Do not promise returns. Show costs, assumptions and the evidence.
6. **Venue adapters** implement `src/exchanges/types.ts`. Include the official signing documentation reference in a comment and add vectors to `tests/signing.test.ts`.

Development setup and commands are in the README. Run `npm run test:live` for the public-endpoint smoke tests when touching adapters.
