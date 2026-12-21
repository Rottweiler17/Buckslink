# Signal accuracy, step 2: per-channel entry rule (proposal, 2026-12-21)

**Status:** approved by the owner and implemented on 2026-12-21. See [signal-accuracy-step2-completion-report.md](signal-accuracy-step2-completion-report.md).

## The owner's rule (2026-12-21)
A signal that states only a price, e.g. `SELL AUDJPY @ 104.440` with no MARKET/LIMIT/STOP wording, is resolved against the **current market price** of the symbol:

| Direction | Entry vs current price | Order type |
|---|---|---|
| SELL | entry **above** current (e.g. 104.440 vs 104.400) | **SELL LIMIT** at the entry |
| SELL | entry at or below current | **MARKET** |
| BUY | entry **below** current | **BUY LIMIT** at the entry |
| BUY | entry at or above current | **MARKET** |

**Every channel has its own style.** For example, some channels mean "enter immediately" even when a price is given. The rule must therefore be a **per-channel setting**.

## Design
1. **Per-channel "entry style"**, stored in the existing `telegram_sources.configuration` JSON. **No migration.**
   * `PRICE_RELATIVE` (default): the owner's rule above.
   * `ALWAYS_MARKET`: every new signal is a market entry; any stated price is informational only.
   * More styles can be added later as channels need them, one at a time with the owner.
2. **Parser.** A price-only entry gets a clear entry type, `AT_PRICE`, instead of `UNKNOWN`, and no warning. Explicit wording always wins over the channel style: `SELL LIMIT`, `BUY STOP`, `NOW` / `MARKET`. This is a contract addition to `EntryType`. Existing stored signals keep their old value.
3. **Resolver.** A pure, deterministic function `resolveEntryOrder(direction, entry, entryStyle, currentPrice)` returns `MARKET`, or `LIMIT` at the price, plus a plain-language reason. It is fully unit-tested with synthetic examples, including the equal-price edge case.
4. **Where the current price comes from.** BucksLink has **no live price feed** yet; it is read-only and has no MT5 connection.
   * The signal card shows the rule in words, e.g. "Sell limit at 104.440 if the price is below it when acted on; otherwise market".
   * The simulation tab resolves it using the current-price field the risk engine already has.
   * Real-time resolution comes with a price feed in a later, separately approved milestone.
5. **Dashboard.** The Source Allowlist gets an "Entry style" choice per channel (ADMIN only), with a one-line explanation of each style.
6. **Still read-only.** This only *interprets* signals. Nothing places orders. MT5 execution stays out of scope per AGENTS.md.

## Note for the owner
A conventional alternative for "SELL entry below the current price" is a **SELL STOP** (wait for the price to fall to the entry) rather than a market order. Your rule chooses market. That is kept as you specified, and can become another channel style later if a channel means "stop".

## Tests
* Parser: price-only, explicit LIMIT/STOP/NOW, and the channel's `SL : x (-35)` / `TP : x (+50)` format.
* Resolver: all rows of the table above, both styles, equal price, and a missing current price (gives "rule only").
* API: entry style saved and validated, ADMIN-only to change.

All tests use synthetic messages only.
