# Signal accuracy, step 2: per-channel entry rule and honest tiles (completion report, 2026-12-21)

**Status: implemented and verified** with unit tests, PostgreSQL tests and a fixture-mode browser check. Nothing is committed. **No orders are placed anywhere**: this only interprets signals, and BucksLink stays read-only.

Proposal: [signal-accuracy-step2-entry-rule-proposal.md](signal-accuracy-step2-entry-rule-proposal.md). The owner approved it on 2026-12-21 ("Build it").

## What changed for the owner
1. **"@ price" signals are no longer flagged.**
   * `SELL AUDJPY @ 104.440` is now entry type **AT PRICE**, with no warning.
   * Under it, the signal card and the timeline show the channel's rule in words, e.g. *"Price-relative: Needs the current price: SELL LIMIT at 104.440 if the current price is below it; otherwise SELL at market."*
2. **Entry style per channel.** The Source Allowlist table has an **Entry Style** column (ADMIN can change it):
   * **Price-relative** (default), the owner's rule:
     * SELL: entry above the current price → SELL LIMIT at the entry; otherwise market.
     * BUY: entry below the current price → BUY LIMIT at the entry; otherwise market.
     * Equal price → market.
   * **Always market**: the channel means "enter now"; the stated price is informational.
   * Explicit wording in a message (LIMIT, STOP, NOW/MARKET, a range) always wins over the channel style.
3. **Simulation.** Each signal's risk simulation has an optional **"Current price"** box. With a price, the rule is resolved, e.g. *"Entry 4185 is above the current price 4180: SELL LIMIT at 4185"*, and the hypothetical position is sized at that price. Without one, it says the rule is unresolved and sizes at the stated price.
4. **Honest tiles:**
   * "Messages Received" (was "Total Signals Ingested");
   * "Structured Signals" (the real signal count);
   * "Signals Needing Attention": only entry signals with a missing SL/TP, conflicting values or ambiguity. It no longer counts chat posts or follow-up updates.
   * The "Warnings Only" filter uses the same definition.
5. **Older signals.** Signals stored before today have type `UNKNOWN` with a price. They are treated exactly like AT PRICE in the display, the rule and the simulation. No data migration is needed.

## Technical summary
* `packages/contracts/src/signal.ts`: `EntryType` gains `AT_PRICE`. New `EntryStyle` (`PRICE_RELATIVE` | `ALWAYS_MARKET`), `ENTRY_STYLES`, `DEFAULT_ENTRY_STYLE` and `EntryResolution`.
* `services/signal-engine/src/parser.ts`: a price-only entry gives `AT_PRICE` and no warning.
* `services/signal-engine/src/entry-resolver.ts` (new, pure): `resolveEntryOrder`.
* Repositories: `StoredSource.entryStyle`, read from `telegram_sources.configuration->>'entryStyle'` (an existing JSONB column, so **no migration**), plus `setSourceEntryStyle`. `upsertSource` preserves the style.
* API (`services/api/src/server.ts`):
  * `PUT /api/sources/entry-style` (ADMIN; validated, workspace-scoped, 404 for unknown chats);
  * `entryResolution` on `/api/messages` and `/api/signals`;
  * `/api/simulation/evaluate` accepts `AT_PRICE` and an optional `entryStyle`, resolves with `currentMarketPrice`, and returns `entryResolution`.
* Dashboard: `apps/dashboard/app/api/sources/entry-style/route.ts` (proxy), plus `page.tsx` and `styles.css` as described above.

## Tests
* New `tests/entry-resolver.test.ts` (8 tests):
  * every row of the rule, equal price, invalid prices, both styles;
  * explicit wording wins;
  * legacy `UNKNOWN` with a price;
  * an end-to-end synthetic message in the common channel format.
* New `tests/entry-style-api.test.ts` (3 tests):
  * the style endpoint: permissions, validation, scoping, preserved by re-save;
  * the rule on messages and signals;
  * simulation resolution (LIMIT, MARKET, unresolved, always market, invalid style).
* Updated, both intentional behaviour changes:
  * `tests/parser.test.ts`: "@ price" is `AT_PRICE` with no warning;
  * `tests/dashboard.test.ts`: the message timeline carries `AT_PRICE`, no warning, and the rule.
* New PostgreSQL integration test: the style is stored in `configuration`, defaults correctly, survives upsert, and stays per workspace.
* Results:
  * `npm test`: **152/152**;
  * `npm run test:integration`: **23/23** (throwaway schema);
  * typecheck (root and dashboard) and lint: clean.
* `npm run build` was not run, because the owner's running dashboard holds `apps/dashboard/.next`.

**Browser check.** It ran in fixture mode on separate ports (API 3101, dashboard 3100) from a temporary copy of the dashboard, so the owner's running servers and real messages were not touched or viewed. The copy and the temporary launch entries were removed afterwards. Confirmed:
* the tiles show 8 / 3 / 1;
* the signal card shows the rule;
* simulation at 4180 gives "SELL LIMIT at 4185";
* changing the entry style to "Always market" saves, and the signal's rule switches.

The only console errors were the 401s from the session check before sign-in, which is expected.

## For the owner to do
* **Restart `npm run dev:api` and `npm run dev:listener`.**
  * The running API does not have the new endpoint yet, so saving an entry style would fail until it is restarted.
  * The worker would keep using the old parser for new messages until it is restarted.
  * The dashboard dev server picks up its changes by itself.
* Set the entry style for each real channel in Source Allowlist.

## Not included (later, each needs approval)
* A live price feed. Rules resolve in simulation only, from a typed-in price.
* More channel styles, e.g. "SELL below the current price → SELL STOP", added channel by channel as needed.
* Any order placement. MT5 execution remains out of scope per AGENTS.md.
