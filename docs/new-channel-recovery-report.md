# Missed messages of newly added channels (completion report, 2026-12-23)

## Problem
The PC slept from about 00:43 to 10:03 on 2026-12-23. After waking, 7 newly added channels had a saved position, but no messages and no gap record.

**Cause:** a channel that has never posted while the listener ran has no saved position. After downtime, Telegram reports such a channel together with its **current** position. The listener asked for everything after that position, got nothing, and saved it as if recovery had worked.

## Fix
| Situation | Now |
|---|---|
| Channel without a saved position | Looks back up to **400 updates** from the current position, and keeps only messages posted after listening stopped |
| Channel enabled during the downtime | Keeps only messages posted after it was enabled (terms review C4: no backfill) |
| The look-back does not reach far enough | Keeps what was found and records an `UPDATE_STATE_LOST` gap |
| Telegram refuses the look-back, or gives no position | Records an `UPDATE_STATE_LOST` gap. It is never silent |
| Rate limit | Waits and retries from the same place, as before |

- "Listening stopped" is the date of the last saved Telegram position, not the heartbeat. A sleeping PC can wake for a moment and send a heartbeat without receiving anything.
- **No new kind of Telegram request.** It is the same `updates.getChannelDifference`, for enabled channels only, at most 5 pages of 100. The 24-hour and 500-message limits still apply.
- No database change.

## Limits
- Messages missed **before** this fix are not fetched: the saved positions have already moved past them.
- Changing a channel's title, on/off state or entry style counts as "enabled at" for a channel without a saved position. This errs on the side of collecting less.
- Tested against a fake client that follows Telegram's documented behaviour, not against the real service. The first real check is the next sleep or restart.

## Verification
- `tests/ingest-new-channel-recovery.test.ts` (5 tests): 4 of them failed on the old code and pass now.
- One new worker test in `tests/ingest-catchup.test.ts`.
- All 273 tests, type checks and lint pass. The listen-only guard test passes unchanged.

## Files
`services/telegram-listener/src/telegram-update-source.ts`, `ingest-worker.ts`, `ingest-catchup.ts`.
