# Completion Report — 5B Step 4: Deletion Handling & 90-Day Retention

**Date:** 2026-12-18
**Approval:** The owner said to start step 4.
**Scope:**
* Implements retention policy §3 (deletions) and §4 (retention job), plus `SOURCE_DELETED` support in code.
* **No schema change.** It uses migration 007, already applied.
* No real Telegram connection was made.

## What was built

| Area | Change |
|---|---|
| Contracts and resolver | `SignalLifecycleStatus` gains **`SOURCE_DELETED`**, a terminal status. The context resolver refuses follow-up actions on it, as it already does for CLOSED and CANCELLED. The API's `status` filter accepts it. |
| `applySourceDeletion` (PostgreSQL and fixture) | One transaction. It erases text, caption, media and event metadata of the matched messages and their revisions, and the **evidence spans** sourced from them, keeping a tombstone with `deleted_at_source` and `content_purged_at`. Signals rooted on those messages become `SOURCE_DELETED`. Channel deletions match by chat. Basic-group deletions, which carry no chat, match only the workspace's basic-group sources. |
| `runRetention` (PostgreSQL and fixture) | One transaction, 90 days. In order: (1) delete signals not updated in the window, with their revisions; (2) delete expired messages no longer referenced, with their revisions; (3) tombstone expired messages still used by a live signal (text and spans erased); (4) prune old gap records. **`dryRun`** runs the same statements and rolls back. |
| Worker | Deletions are applied as they arrive, with stats counting deletions applied, messages purged and signals marked. Retention runs at start-up and then every 24 h; logs carry counts only. |
| CLI | `npm run retention:run [-- --dry-run]` (postgres mode) |
| Dashboard | A "Deleted at source on …" or "Content expired under the 90-day retention policy on …" label replaces erased text. Status badge `SOURCE DELETED`. |

## Tests

| Suite | Result |
|---|---|
| `npm test` | **123/123** (116 earlier plus 7 new in `tests/retention-deletion.test.ts`). The new tests cover: channel deletion; basic-group matching and workspace isolation; resolver terminal status; nothing removed inside the window; dry run vs real run; tombstoning of messages still used by a live signal; and the worker applying deletions, running retention at start-up and after 24 h, with **no message text in logs**. One existing worker test now deletes an unknown message ID, since deletions are no longer deferred. |
| `npm run test:integration` | **20/20** against a throwaway schema in `buckslink`. A new PostgreSQL test **scans messages, message revisions and signal-revision JSON for a text marker** and confirms nothing remains after deletion or retention. It also checks basic-group matching, the dry-run prediction and tombstoning. 0 leftover schemas. |
| Typecheck, lint, build | Clean (21 routes) |
| Retention dry run on `buckslink` | `0` of everything would be removed today. Row counts are unchanged (8 messages, 2 signals). |

## Notes

* **Evidence spans** are erased together with their source message's text, which is stricter than "with the signal". The retention policy now states this.
* **Synthetic fixture rows** in `buckslink` (from about 2026-10-22) become eligible for retention around **2027-01-20**.
* The dashboard labels were verified by build and typecheck only. Fixture mode has no deleted or expired messages to show, and producing them needs a real or simulated deletion, which step 6 will exercise.

## Remaining 5B steps

* **3b:** bounded gap catch-up (24 h / 500 messages per chat).
* **5:** real Telegram status in `/health` and the dashboard.
* **6:** the owner's live test.
