# Completion Report — 5B Step 2: Update Normalizer & Allowlist Filter

**Date:** 2026-12-18
**Approval:** The owner said to start step 2.
**Scope:**
* Pure TypeScript only: no Telegram connection, no database access, no network.
* No schema change; no change to existing code paths.
* Nothing calls this module yet. The worker (step 3) will.

## What was built

**New module:** `services/telegram-listener/src/ingest-normalizer.ts`

| Export | Purpose |
|---|---|
| `RawTelegramUpdate` | Library-agnostic input (`new`, `edit` or `delete`) that the worker builds from GramJS objects |
| `Allowlist` | Enabled chat IDs for one workspace, built from `telegram_sources` |
| `normalizeTelegramUpdate(update, allowlist)` | Returns `ingest` (a `TelegramMessageEvent` for the existing `repository.ingest`), `delete` (a `DeleteEvent`) or `drop` (a reason only) |
| `toMarkedChatId(peer)` | Converts a raw MTProto peer to the marked chat-ID format, for delete updates |
| `DropCounters` | Content-free counts of drop reasons, for logs |

**Chat-ID format, verified in the installed GramJS source.**
* Discovery stores `Dialog.id`, which is `getPeerId(entity)`. Incoming messages expose `message.chatId`, which is `getPeerId(peer)`.
* Both are **marked** IDs: `-100<id>` for channels and supergroups, `-<id>` for basic groups.
* So allowlist matching compares the stored strings directly.

## Rules enforced (terms review and retention policy)

| Rule | Behaviour |
|---|---|
| **C2: allowlist only** | Checked **first**, before anything else is read or validated. Drops return only `{ reason }`, never content. Disabled and non-allowlisted chats are dropped. |
| **R3: no sender identity** | The event is built field by field, and nothing from the raw update is spread in. Extra fields such as sender ID or name **cannot** reach storage; a test injects them and checks. |
| **C1: no media analysis** | Media-only messages are dropped (`NO_TEXT`). For media with a caption, only the caption and the media *kind* are kept (`reference: 'not-stored'`). |
| **Minimisation** | Metadata is exactly `{ origin: 'telegram' }`. Service messages (pins, joins) are dropped. |
| **Safety** | Text over 8,192 characters is refused rather than truncated, so partial text is never parsed. Invalid IDs and timestamps return `MALFORMED`. |
| **Deletes** | For channels, an allowlisted chat yields a delete event and a non-allowlisted one is dropped. Basic-group deletes carry no chat (a Telegram protocol fact), so the IDs are passed on and the worker resolves them among the workspace's group sources in step 4. |

## Tests

`tests/ingest-normalizer.test.ts` has **12 tests**, all with synthetic IDs and text. They cover:
* mapping a new message, and mapping an edit with reply-to;
* the allowlist: non-allowlisted, disabled and invalid IDs, and checking the allowlist before validation;
* drops: service, media-only, empty and oversized messages; malformed IDs and timestamps;
* caption-only media;
* that sender data never leaks;
* delete handling;
* `toMarkedChatId`;
* drop counters;
* **end to end:** normalized events go through the existing `repository.ingest`, producing a parsed `XAUUSD SELL` signal and then an `edited` revision.

## Verification

| Check | Result |
|---|---|
| `npm test` | **101/101 pass** (89 earlier plus 12 new) |
| Typecheck, lint | Clean |
| Purity check | No Telegram-client, database, network or forbidden-method references in the module |
| Build, integration | Not re-run. No dashboard, SQL or repository code changed. |

## Notes for step 3

* The worker maps GramJS events to `RawTelegramUpdate` in its own small adapter. That keeps this module free of GramJS and easy to test.
* Positive chat IDs are accepted only because synthetic fixtures and the mock use them. GramJS gives positive IDs only to *users*, and discovery never stores user chats, so they never match a real allowlist.
* The forbidden-method guard test (C3: no read receipts, status or typing) is part of step 3, as planned.
