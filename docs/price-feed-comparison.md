# Live price feed: provider comparison (2026-12-22)

**Status:** the owner chose Tiingo on 2026-12-22; see the [test report](price-feed-step1-test-report.md). Prices and terms were read on the providers' own sites on 2026-12-22. This is a reading of the terms, not legal advice.

## What BucksLink needs
- When a price-only signal arrives, the current price of **one symbol**, to choose limit or market.
- Stored signals so far use **AUDJPY, CHFJPY, EURUSD and XAUUSD**, so forex and gold are essential. Indices and crypto would be useful later.
- Low volume: about one request per price-only signal.
- Read-only: a key that cannot place orders (`AGENTS.md`).

## Comparison
| Provider | Lowest suitable plan | Forex + gold | Limits | Use allowed on that plan | Main concern |
|---|---|---|---|---|---|
| **Tiingo** | Free to try; Power $30/month | Yes, both in the FX feed | Free: 50/hour, 1,000/day. Power: 10,000/hour | Individual, internal use | **Prices may not be stored** on Free or Power. The pages do not say whether Free is real-time |
| **Twelve Data** | Grow $29/month | Yes. The free plan has **no gold** | 55 credits/minute | Personal or internal | Its commodities page says REST prices are "updated minutely", so gold may be up to a minute old |
| **Massive** (ex Polygon.io) | Currencies Starter $49/month | Forex yes. Gold ticker exists, but its FAQ says gold quotes were sparse Jan 2021 to Aug 2025 | Unlimited calls | Personal, non-commercial | Gold quality needs checking. Storage is allowed while subscribed |
| **TraderMade** | Live £399/month | Forex yes. Gold not confirmed on standard plans | 1.25M/month | Internal, plus own signed-in customers | Price |
| **OANDA** (broker) | Practice account; API cost not stated | Forex and "metals"; gold not named | 120/second | Licence not reviewed | The token gives account access **including orders**; no read-only option found |
| **Capital.com** (broker) | Demo account; API cost not stated | Whole platform, including silver and indices | 10/second | Licence not reviewed | States that **read-only keys do not exist**; also needs a password login |

**Indices** (US30, NAS100, GER40): no market-data provider above confirmed them on the listed plan. Massive sells indices separately.

## Recommendation: Tiingo, starting on the free plan
1. It covers forex and gold in one feed, and can be tested before paying.
2. Its key is for data only.
3. Expected volume fits 50 requests an hour. If not, or if free prices turn out delayed, Power is $30/month.

**Fallback:** Twelve Data Grow at $29/month, if Tiingo's prices are poor. Check gold freshness first.

**Not recommended:** the broker APIs. Their keys can trade, which conflicts with the read-only rule.

## How it would work
- One small price module, so the provider can be swapped. Off by default.
- Only the symbol is sent to the provider. Never message text, channel names or account details.
- The price stays in memory for a few seconds. BucksLink saves only the result (LIMIT or MARKET), the time and the provider name, **not the price**, because of Tiingo's storage rule. **Correction (2026-12-22):** on the free plan the rule also covers saved results, so nothing is saved now; see [signal-results-report.md](signal-results-report.md#limit-or-market-also-on-demand).
- If the price is missing, stale or the symbol is unsupported, the signal stays "needs current price". It never guesses.
- The API key goes in `.env`, entered by the owner. It is never logged or shown.
- No orders are placed.

Saving the result may need a small database change. The SQL would be shown for approval first.

## Before relying on it
- **Compare prices.** The feed will differ slightly from the owner's broker. When entry and price nearly match, that can flip limit to market. A small tolerance per symbol may be needed.
- **Confirm with Tiingo** that saving a LIMIT/MARKET result is acceptable, and whether the free plan is real-time.
- **If BucksLink gets other users,** this plan no longer fits. Tiingo lists $50/month for internal commercial use, and $250/month (startup) or $500/month (enterprise) to show data to others.

## Sources
- Tiingo: [pricing](https://www.tiingo.com/about/pricing), [forex](https://www.tiingo.com/products/forex-api), [terms](https://www.tiingo.com/tos) (storage rule read directly; later sections in summary only)
- Twelve Data: [pricing](https://twelvedata.com/pricing), [commodities](https://twelvedata.com/commodities), [terms](https://twelvedata.com/terms)
- Massive: [currencies](https://massive.com/currencies), [market data terms](https://massive.com/legal/market-data-terms-of-service)
- TraderMade: [pricing](https://tradermade.com/pricing), [terms](https://tradermade.com/terms-and-conditions)
- OANDA: [introduction](https://developer.oanda.com/rest-live-v20/introduction/), [development guide](https://developer.oanda.com/rest-live-v20/development-guide), [authentication](https://developer.oanda.com/rest-live-v20/authentication)
- Capital.com: [API documentation](https://open-api.capital.com/)
