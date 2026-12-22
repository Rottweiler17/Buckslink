# Live price feed, step 1: Tiingo test (completion report, 2026-12-22)

**Result:** the free plan is fresh enough for the entry rule. Connected afterwards: see [step 2](price-feed-step2-connect-report.md).

## Live test (Tuesday, about 07:10 UTC, market open)
Six requests, 9 seconds apart, for four symbols. "Fresh" means at most 60 seconds old.

| Symbol | Fresh answers | Oldest price | Price updates seen | Widest spread |
|---|---|---|---|---|
| EURUSD | 6/6 | 9.7 s | 6 | 0.0028% |
| AUDJPY | 6/6 | 2.3 s | 6 | 0.0076% |
| CHFJPY | 6/6 | 1.8 s | 6 | 0.0086% |
| XAUUSD (gold) | 6/6 | 2.5 s | 6 | 0.0028% |

This answers the open question in [price-feed-comparison.md](price-feed-comparison.md): free-plan prices were not delayed.

**Not tested:** agreement with the owner's broker, quiet or fast markets, the weekend, and the real rate-limit answer. It was one minute on one day.

## What was built
- `services/market-data/src/tiingo-price-feed.ts`: fetches current prices. Several symbols cost one request, and a price is reused for 3 seconds. Problems return a reason (`STALE`, `UNSUPPORTED_SYMBOL`, `RATE_LIMITED`, `UNAUTHORIZED`, `UNAVAILABLE`, `INVALID_RESPONSE`), never a guess. After a rate-limit answer it waits 5 minutes.
- `npm run prices:check`: the test above. It uses 6 of the 50 free requests per hour.
- `tests/price-feed.test.ts`: 5 tests with synthetic answers.

**Safety:** only symbol names are sent. The key travels in a header, is never printed, and is not forwarded on a redirect. Prices are not written to the database, files or logs. No new dependencies, no database change, and nothing in BucksLink calls the module yet.

## Compare with your broker
```powershell
npm run prices:check -- --show-prices
```
Compare the last prices with your trading platform at the same moment. The usual difference decides whether a tolerance is needed.

## Next step (needs approval)
Resolve each new price-only signal when it arrives and save only LIMIT or MARKET, the time and the provider.
