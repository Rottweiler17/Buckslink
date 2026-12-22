# Listener connection recovery: completion report (2026-12-22)

## What the owner saw
The listener connected on 21 Dec at 22:43 UTC. At 10:22 local time on 22 Dec the network dropped (`ENETUNREACH`), and from then on the terminal printed `Error: TIMEOUT` over and over. No `ingest.backoff` line appears in the pasted log.

## Causes
Both were reproduced offline, without contacting Telegram.

1. **The worker could freeze.** Telegram requests had no deadline. With the network down, a request (or the first connect) never returned, so the 10-second tick stopped: no retry and no heartbeat.
2. **Dead clients kept pinging.** Stopping a connection called GramJS `disconnect()`, which leaves its ping loop running and printing `TIMEOUT`. Only `destroy()` ends it.

GramJS also reconnected silently on its own, so the worker did not know it should recover the messages missed in between.

The pasted log is partial, so which of these happened first that morning cannot be proven.

## Changes
| File | Change |
|---|---|
| `connection-guard.ts` (new) | Deadlines for Telegram work, safe error codes, and sockets that cannot reopen after a stop |
| `telegram-update-source.ts` | Deadlines: 15 s per socket, 45 s to start, 90 s per recovery request. Any drop is reported to the worker. `destroy()` on stop. Raw library output is off |
| `ingest-worker.ts` | One backoff per drop; late errors from an old connection are ignored; backoff resets only after 60 s of stable connection |
| `telegram-client-adapter.ts` | The API's login and discovery client also uses `destroy()` |

**Behaviour now:** drop, then `ingest.backoff` with a code such as `ENETUNREACH`, then retries from 1 s up to 5 min, then `ingest.connected`. Missed messages are recovered within the existing 24 h / 500-per-chat limits. No restart is needed. An unexpected library error that does not end the connection is logged as `ingest.source_notice` (class name only).

No new Telegram calls, dependencies or database changes. The listen-only guard test now also covers the new file.

## Verification
- `tests/connection-recovery.test.ts`: 8 tests, including a real GramJS connection to a local server that is then cut.
- One-off check with a connection that stays open but goes silent: reported after 39 s, no stray output, no reconnect after stop.
- **Not tested:** a real network drop against Telegram. To check, turn Wi-Fi off for a minute with the listener running, then on again.
