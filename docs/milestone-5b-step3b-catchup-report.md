# Milestone 5B step 3b: bounded gap recovery, completion report (2026-12-18)

**Status: implemented and verified offline.** Nothing connected to Telegram. The kill switch is still off. Nothing is committed (branch `development`).

## What it does
When the ingestion worker restarts or reconnects, it recovers messages it missed, within the limits approved in ADR-003 §5:

| Situation | Behaviour |
|---|---|
| First start of an account | Saves the current Telegram update position. Fetches nothing (no history backfill, terms review C4). |
| Down for 24 h or less | Fetches missed updates from the saved position. Keeps at most **24 h** and **500 new messages per chat** from **allowlisted, enabled** chats. Everything else is a gap record with the count skipped. |
| Down for more than 24 h | Fetches nothing. The whole period becomes a `CATCHUP_TIME_LIMIT` gap per enabled chat. *(Owner to confirm, see below.)* |
| Enabled channel without a saved position (added 2026-12-23) | Looks back up to 400 updates and keeps messages posted after listening stopped. See [new-channel-recovery-report.md](new-channel-recovery-report.md). |
| Telegram says the backlog is "too long" | `UPDATE_STATE_LOST` gap. Messages Telegram still returns are bounded as above; the worker then resumes from now. |
| A live update is missed while running | The same bounded recovery runs, at most once per minute. |
| Telegram error during recovery (e.g. `FLOOD_WAIT`) | Normal backoff. The saved position does not move, so the retry starts from the same place. |

Deletions found during recovery are always applied (retention policy §3). Edits are applied unless they belong to a message the bound skipped.

## Key finding
GramJS 2.26.22 has no working catch-up: its `catchUp()` is an empty `// TODO`. BucksLink therefore calls the MTProto recovery methods itself, and only from `telegram-update-source.ts`:
* `updates.getState`
* `updates.getDifference`: at most 10 slices, `pts_total_limit` 5000
* `updates.getChannelDifference`: allowlisted channels only, at most 5 pages of 100

None of these mark anything read, change online status or send anything. They are the ADR-003 §5 exception. History calls (`getHistory`, `getMessages`) remain banned.

## Files
**New**
* `services/telegram-listener/src/ingest-catchup.ts` (pure, deterministic):
  * `boundCatchUp` applies the 24 h / 500-per-chat bound and returns gap ranges;
  * `SequenceTracker` follows the live `pts` / `pts_count`, detects holes and never saves a position past one;
  * the request-cap constants.
* `tests/ingest-catchup.test.ts`: 11 tests (bound, tracker, mappers, worker recovery flows).
* This report. It replaces the interim `milestone-5b-step3b-progress-note.md`, which has been removed.

**Changed**
* `telegram-update-source.ts`:
  * one `Raw` handler replaces the three message-event handlers, because only raw updates carry `pts`;
  * new pure mappers `mapGramJsRawUpdate`, `mapDifferencePage`, `markedChatIdOfPeer`;
  * `getUpdateState()` and `fetchMissedUpdates()`.
  * No sender fields are copied. Private chats produce a sequence position only, never content.
* `ingest-worker.ts`:
  * holds live updates during recovery and replays them in order afterwards;
  * new `CATCHING_UP` status;
  * saves the position on each tick and at shutdown;
  * resync when a live update is missed (at most once a minute);
  * new stats: `catchUps`, `catchUpRecovered`, `catchUpSkipped`, `sequenceGaps`;
  * `drain()` now waits for updates queued while it was waiting.
* `repository.ts`:
  * `AccountUpdateState`;
  * `IngestTarget.updateState`;
  * `saveIngestUpdateState`, `listIngestChannelPts`, `saveIngestChannelPts`.
* `postgres-repository.ts`, `fixture-repository.ts`: implementations of the above. **No schema change**: they use the `update_*` and `channel_pts` columns from migration 006. Disconnect already removes both, so a reconnected account starts fresh (C4).
* `tests/ingest-worker.test.ts`:
  * the listen-only guard now also scans `ingest-catchup.ts`;
  * it now also bans `getDialogs` / `iterDialogs` / `GetDialogs` / `GetFullChannel` / `getParticipants` / `GetParticipants`;
  * new guard test: recovery calls appear only in the update source and always carry their caps, and the cap constants are 24 h / 500.
* `tests/integration/postgres-repository.test.ts`: new test covering persistence, restart, clearing and disconnect removal.
* `package.json`: registers the new test file.
* Docs:
  * `decisions/ADR-003-telegram-ingestion-worker.md`: new step 3b implementation status;
  * `runbooks.md`: a "Missed messages after downtime" section, plus a fix for the stale "deletions not applied" line.

## Verification
* `npm test`: **135/135** (was 123; 12 new).
* `npm run test:integration`: **21/21** in a throwaway `pipsync_it_*` schema in `buckslink`. 0 schemas left behind.
* `npm run typecheck`, `npm run lint`: clean. `npm run build`: OK.
* `npm run dev:listener` with the real `.env`: logs `ingest.disabled` and exits (kill switch confirmed; the new GramJS imports load).
* Logs carry counts and IDs only. A test asserts no message text appears.

**Not verifiable offline:** how Telegram actually answers the difference calls for your account. That is covered by the step 6 live test. The unit tests use a mock source, and the mappers are tested with plain objects shaped like GramJS's.

## Deviations to note (owner)
1. **Downtime over 24 h recovers nothing.** Recovery reads forward from the stop point, so it would only return messages older than the 24 h bound, at the cost of many requests. The whole period is recorded as a gap instead.
2. **The 500 cap keeps the earliest 500 messages** after the stop point, so the recovered history is contiguous. The rest of that chat's backlog is a `CATCHUP_COUNT_LIMIT` gap.
3. Channels that Telegram does not flag as "too long" are assumed to be included in the account difference (standard MTProto behaviour). The step 6 live test should confirm this, e.g. by stopping the worker for a few minutes while a monitored channel posts.

## Remaining 5B steps
* **5:** real Telegram status in `/health` and on the dashboard, from `ingest_status`, the heartbeat and recent gaps.
* **6:** owner live test with `TELEGRAM_INGESTION_ENABLED=true`, including a short stop/start to exercise recovery.
