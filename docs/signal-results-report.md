# Signal results (completion report, 2026-12-22)

The new **Signal Results** tab shows what each recent signal would have done: take-profit first, stop-loss first, or neither, with a win rate per channel. It never places orders.

## How to use it
Needs `PRICE_FEED_ENABLED=true` and `TIINGO_API_KEY` in `.env`. Restart `npm run dev:api`, open **Signal Results**, choose 7, 14 or 30 days and press **Check results**.

## Design: worked out on demand, nothing saved
The API reads the stored signals, fetches one-minute prices from Tiingo, works out the results in memory, returns them and forgets them. There is **no new table and no migration**. Tiingo receives only symbol names and dates. The answer contains no prices.

This follows from Tiingo's terms, section 1.6(a): on the free Starter plan, neither prices nor anything derived from them may be kept in storage.

One-minute highs and lows also mean that short price spikes are not missed, unlike checking the live price now and then.

## Rules
| Topic | Rule |
|---|---|
| Win | First take-profit reached before the stop-loss, even if the stop is hit later |
| Loss | Stop-loss hit before any take-profit |
| Not counted | Breakeven stop, closed or cancelled by the channel, entry never reached, unclear, not checked |
| Start | First full minute after the message. Nothing earlier counts |
| Entry | Message wording first, then the channel's entry style. A range counts as a limit at its nearest edge |
| Edits | Apply from when they were made. An entry edited after it was filled is ignored, so a channel cannot rewrite history |
| Deleted messages | Still shown and counted, and marked as deleted |
| Target and stop in the same minute | **Unclear**, never guessed |
| Tracking | 7 days per signal |

The win definition, the 7 days and the range rule are defaults chosen for this version. The owner can change them.

## Limits
- Prices are mid prices from Tiingo, without spread. A broker's result can differ when a level is only just touched.
- A win rate is not profit, so the tab also shows the [net result in R](results-r-and-migration-runner-report.md). Under 20 finished signals it is marked "too few to judge".
- Results use at most 30 of the free plan's 50 requests an hour. Four consecutive days of one symbol cost one request.
- Indices such as US30 are not covered. Holiday closures may show "some price data was missing".
- Signals removed by the 90-day retention job cannot be checked.

## LIMIT or MARKET, also on demand
Until 2026-12-22 the listener saved LIMIT or MARKET on each price-only signal. That is a result derived from Tiingo prices, which section 1.6(a) does not allow the free plan to keep. The owner chose to stay on the free plan, so:

- The listener no longer uses prices and saves no decision. The code for it was removed.
- **Check limit / market** on the Structured Signals tab, or **Check results**, works it out from the first price within 5 minutes after the entry was posted. Both buttons do the same check, for the period chosen on the Signal Results tab.
- It also works for signals without a stop-loss or take-profit, and for older signals inside that period.
- The answer stays in the open page only. It disappears on reload or sign-out.
- With the owner's approval, the one saved decision was permanently deleted from the database. A before/after check showed all other data on the 7 signals unchanged. No migration.

This is a reading of the terms, not legal advice.

## Verification
- `tests/signal-results.test.ts`: 15 tests on invented signals and prices.
- Tiingo history tested live: complete one-minute bars for EURUSD and XAUUSD, mid prices, and AUDJPY data from 80 days earlier.
- Real stored signals, last 14 days, counts only: 5 signals, 4 requests, about 5 seconds. 1 loss, 2 waiting, 2 not checked because price was already past a level at entry.
- Browser: separate copy with invented signals; the result outcomes and LIMIT/MARKET on cards, timeline and results displayed correctly, and sign-out cleared them.
- **Not tested:** the production build, because the owner's running dashboard uses its folder.

## Main files
`services/signal-engine/src/result-evaluator.ts`, `services/market-data/src/tiingo-price-history.ts`, `services/market-data/src/signal-results.ts`, `packages/contracts/src/signal-result.ts`, `GET /api/signals/results` in `services/api/src/server.ts`, dashboard `results-panel.tsx`.
