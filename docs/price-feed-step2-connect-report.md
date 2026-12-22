# Live price feed, step 2: connected to signals (completion report, 2026-12-22)

When a price-only signal such as `SELL CADJPY @ 108.250` arrives, the listener fetches the current price and applies that channel's entry style. The dashboard then shows, for example, **SELL LIMIT at 108.250**. BucksLink still places no orders.

> **Superseded on 2026-12-22.** The listener no longer decides or saves LIMIT/MARKET, because Tiingo's free plan does not allow keeping such results. It is now worked out on demand: see [signal-results-report.md](signal-results-report.md#limit-or-market-also-on-demand). The rest of this report is history.

## Turn it on
Off by default. In `.env`, next to `TIINGO_API_KEY`:

```
PRICE_FEED_ENABLED=true
```
Restart the API and the listener. The listener logs `prices.enabled`, or `prices.disabled` with the reason. Setting it to `false` and restarting the listener turns it off; messages are stored either way.

## Rules
| Case | Result |
|---|---|
| Price-relative, SELL above / BUY below the market | LIMIT at the entry |
| Price-relative, otherwise (also exactly equal) | MARKET |
| Always market | MARKET, without a price request |
| Message says LIMIT, STOP, NOW or gives a range | The message wins; nothing to decide |
| Signal over 2 minutes old when read (e.g. recovered after downtime) | Not decided |
| Price missing, over 60 seconds old, symbol not covered, or request limit reached | Not decided, with the reason |

- SELL is compared with the bid and BUY with the ask, the prices such an order would trade at.
- Each signal is decided **once**. Changing the channel's style later does not rewrite it.
- An edit that only changes SL or TP keeps the decision. An edit that changes the entry gets a new one, if made within 2 minutes of the original post.

## What is saved
In the existing `signals.entry_specification` JSON (**no migration**): LIMIT, MARKET or not decided; the style; the time; the provider; and any reason. **The market price is never saved or logged.** Tiingo receives only the symbol name. The log line `entry.decided` has the outcome only, without symbol or price.

The price request runs beside the message queue, so a slow answer cannot delay storing messages.

## Verification
- `tests/entry-decision.test.ts` (9 tests) and a new PostgreSQL test, all with synthetic data.
- Real Tiingo price for gold, with entries far above and below the market: LIMIT or MARKET was right in all four SELL/BUY cases.
- Dashboard, separate copy with invented signals: limit, market, not decided and never-asked all read correctly on the signal cards and the message timeline.
- **Not tested:** a real channel signal from Telegram to dashboard; the production build (the owner's running dashboard uses its folder).

## Limits
- Tiingo's price differs slightly from the owner's broker, so an entry very close to the market can go the other way. No tolerance is applied yet.
- The free plan allows 50 requests an hour. Beyond that, signals stay not decided for at least 5 minutes.
- Indices such as US30 are not covered.
- Signals stored earlier are not decided afterwards.

## Noticed, not changed
In fixture mode with login switched off, `/api/auth/me` never answers and the dashboard stays on "Checking session". Postgres mode always requires login, so it is not affected.

## Main files
`services/market-data/src/entry-decider.ts` (new), `services/signal-engine/src/entry-resolver.ts`, `context-resolver.ts`, `ingest-worker.ts`, `worker.ts`, the three repository files, `config.ts`, `server.ts`, `packages/contracts/src/signal.ts`, dashboard `page.tsx` and `styles.css`.
