# Milestone 5B — Data Retention & Deletion Policy

**Date:** 2026-12-17
**Status:** **Approved by the owner on 2026-12-17** (decisions R1–R6 in §5). It is binding from the first real Telegram message that BucksLink stores.
**Basis:**
* The Content Licensing terms license Telegram data only "to the extent strictly required" ([terms review](milestone-5b-telegram-terms-review.md) §2, §8).
* The terms say nothing about deletions, so conservative defaults apply.

## 1. Principles

1. **Collect only what the signal pipeline needs**, from allowlisted chats only (C2).
2. **Keep Telegram-derived data for 90 days, then delete it**: text, messages *and* signals (R1, R2).
3. **Respect deletions** made in Telegram, immediately.
4. **Never use the data for AI/ML** (C1), and never share it with third parties.

## 2. Retention by data class

| Data | Where | Retention | Notes |
|---|---|---|---|
| Message text and caption | `telegram_messages.content`, `message_revisions.content_snapshot` | **90 days** from receipt (R1) | See the purge rules in §4 |
| Message records (IDs, timestamps) | `telegram_messages`, `message_revisions` | Deleted with the text after 90 days. A row survives only as a **tombstone** (no text or metadata) while a still-retained signal references it. | Foreign keys from `signals` and `signal_revisions` require this |
| Raw event metadata | `raw_event_metadata`, `event_metadata` | Same as the text | Minimised to IDs, timestamps and edit flags |
| Media | Not stored | Never | Only the media *kind* is recorded. Bytes are never downloaded. |
| Sender identity in groups | Not stored | Never (R3) | Signals are tracked per chat, not per person |
| Structured signals and signal revisions | `signals`, `signal_revisions` | **Deleted 90 days after the signal's last update** (R2) | `evidence.spans` are verbatim excerpts, so they are erased **together with the source message's text** (on deletion or expiry), even when the signal itself is still retained. **Consequence the owner accepted:** no signal history older than about 90 days. |
| Discovered-channel directory | `telegram_discovered_channels` | Until disconnect | Already implemented |
| Account profile (phone, name, username, user ID) | `telegram_connections` | Until disconnect | Phone at rest is still an open decision (5A status §3) |
| Ingest checkpoints | `telegram_ingest_state` (ADR-003) | Until disconnect | No message content |
| Gap events | `telegram_ingest_state` / gap log | 90 days | No message content |
| Application logs | stdout / log files | **30 days** (R6) | They already exclude message text, codes and session data |

## 3. Deletion handling

| Event | Action |
|---|---|
| A message is deleted in Telegram, and the delete update is received | Its text, captions, metadata and evidence spans are purged **immediately**, leaving a tombstone. If it was the **root** of a signal, the signal's status becomes the **new `SOURCE_DELETED`** lifecycle status (R4). This needs a migration in 5B (extending the `signal_status` enum). The signal then expires under the normal 90-day rule. |
| A source is disabled (de-allowlisted) | Collection stops immediately. Stored data follows the **normal 90-day schedule** (R5). |
| Telegram disconnect | As already implemented: session, directory and connection deleted; sources disabled. Stored messages and signals follow the 90-day schedule. |
| The owner asks to erase a source | **Out of 5B scope** unless the owner adds it. The 90-day expiry already bounds the data. |
| Workspace deletion | **Out of 5B scope.** Not supported today: `telegram_sources.workspace_id` has no `ON DELETE CASCADE`. |

**Edits.** Every revision is kept, for the same 90 days.

## 4. Enforcement (5B implementation items)

A **daily retention job** (in the worker, per ADR-003) does the following in batches. It logs counts only.

1. **Delete expired signals:** signals with `updated_at` older than 90 days, together with their `signal_revisions`.
2. **Delete expired messages:** messages received more than 90 days ago that are no longer referenced by any remaining signal or signal revision, together with their `message_revisions`.
3. **Tombstone the rest:** messages older than 90 days that are still referenced by a remaining (recently updated) signal get their text, captions, metadata and revision snapshots set to NULL.
4. **Prune gap events** older than 90 days.

**Event handlers and tests.**
* A **delete-update handler** in the worker purges immediately and applies `SOURCE_DELETED` (ADR-003 §3).
* **Integration tests** must prove:
  * expired signals and messages are removed;
  * referenced messages are tombstoned;
  * remote deletion purges immediately and sets `SOURCE_DELETED`;
  * after a purge, no message text remains in messages, revisions or evidence spans.

**Dashboard.** It shows "content expired" or "deleted at source" where text is gone.

## 5. Owner decisions (2026-12-17)

| # | Decision | Chosen |
|---|---|---|
| R1 | Message text retention | **90 days** |
| R2 | Signal retention | **90 days after the signal's last update** (same window as the text). The owner chose this over the proposed "keep until deleted". |
| R3 | Group sender identity | **Store nothing** |
| R4 | Status for a signal whose source message was deleted | **New `SOURCE_DELETED` status** (needs a migration) |
| R5 | Purge immediately when a source is disabled | **No**, the normal schedule applies |
| R6 | Log retention | **30 days** |

**Owner sign-off:** ☑ Approved, 2026-12-17.

## 6. Implementation status (2026-12-18, 5B step 4)

**Implemented:** §3 deletion handling and §4 items 1–4.
* `applySourceDeletion` and `runRetention`, in PostgreSQL (one transaction each) and the fixture repository.
* The worker applies deletions immediately and runs retention at start-up and then every 24 h.
* Manual command: `npm run retention:run -- --dry-run` (a dry run rolls back).
* The dashboard shows "Deleted at source" and "Content expired" labels and a `SOURCE DELETED` status.

**Clarification:** evidence spans are erased with their source message's text, not only when the signal expires. This is the stricter reading of "no text remains after purge".
