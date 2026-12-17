# Milestone 5B — Data Retention & Deletion Policy (DRAFT, needs owner decisions)

**Date:** 2026-12-17
**Status:** **DRAFT.** It becomes binding when 5B is approved. The values marked **[DECIDE]** are proposals; the owner chooses.
**Basis:**
* The Content Licensing terms license Telegram data only "to the extent strictly required" to operate the service ([terms review](milestone-5b-telegram-terms-review.md) §2, Q1).
* The terms say nothing about deletion handling, so conservative defaults apply.

## 1. Principles

1. **Collect only what the signal pipeline needs**, from allowlisted chats only.
2. **Keep raw text only as long as it is useful** for auditing a parsed signal. Keep the structured signal longer.
3. **Respect deletions** made in Telegram.
4. **Never use the data for AI/ML** (terms review C1), and never share it with third parties.

## 2. Data classes and retention

| Data | Where | Proposed retention | Notes |
|---|---|---|---|
| Message text and caption | `telegram_messages.content`, `message_revisions.content_snapshot` | **[DECIDE] 90 days** from receipt, then the text is purged (set to NULL) | Needed for parsing and for checking a signal against its source. After the purge the message row stays as a tombstone (IDs and timestamps) so that signal references remain valid. |
| Media | Not stored | Never stored | Only the media *kind* is kept (photo, document). Images, files and bytes are never downloaded. |
| Raw event metadata | `raw_event_metadata`, `event_metadata` | Same as the text; purged together with it | Minimised to IDs, timestamps and edit flags. No sender profile data. |
| Sender identity | Not stored | Never stored | Channel posts carry no individual sender. For groups, **[DECIDE]**: store nothing (proposed), or a hashed sender ID only if needed to tell signal authors apart. |
| Structured signals and revisions | `signals`, `signal_revisions` | **[DECIDE] kept until the owner deletes the workspace or source** | These are derived records: instrument, direction, prices, lifecycle. `signal_revisions.structured_interpretation` holds parsed fields and `evidence.spans`, which are verbatim excerpts. Spans count as message text and are purged with it, leaving the structured fields. |
| Discovered-channel directory | `telegram_discovered_channels` | Until disconnect; refreshed on sync | Already implemented. |
| Account profile (phone, name, username, user ID) | `telegram_connections` | Until disconnect | Already implemented. Phone at rest is an open decision (5A status §3). |
| Ingest checkpoints and gap log | `telegram_ingest_state` (ADR-003) | Checkpoints until disconnect; gap events for 90 days | No message content. |
| Application logs | stdout / log files | **[DECIDE] 30 days** | They already exclude message text, codes and session data. |

## 3. Deletion handling

| Event | Action |
|---|---|
| A message is deleted in Telegram, and the delete update is received | Purge its text, captions, metadata and evidence spans **immediately**; keep a tombstone. If the message was the root of a signal, set the signal's status to **`SOURCE_DELETED`**. **[DECIDE]** whether this is a new lifecycle status (proposed; it needs a migration) or `CANCELLED` with an explanation. |
| A source is disabled (de-allowlisted) | Collection stops. Existing data follows the normal retention schedule. **[DECIDE]**: also purge its text immediately? Proposed: no, normal schedule. |
| Telegram disconnect | Already: the session, directory and connection are deleted and sources are disabled. Stored messages follow normal retention. |
| The owner requests erasure of a source | A new admin action purges every message and revision of that source and deletes its signals. It needs a UI and an audit-log entry, so it is in **5B scope**. |
| Workspace deletion | Not supported today. `workspaces` cascades to members, sessions, connections and discovered channels, **but** `telegram_sources.workspace_id` has no `ON DELETE CASCADE`, and messages and signals reference sources. A workspace-erasure procedure, or a migration adding cascades, is needed. **[DECIDE]** whether that is in 5B scope. |

**Edits.** Every revision is kept for the audit trail, within the same text-retention window.

## 4. Enforcement (5B implementation items)

1. A daily retention job, in the worker or a separate script, purges text older than the retention window in batches. It logs counts only.
2. A delete-update handler in the worker (ADR-003 §3).
3. Integration tests covering:
   * the purge keeps the tombstone and the signal;
   * deletion purges immediately;
   * no text remains after the purge in messages, revisions or evidence spans.
4. The dashboard shows "content purged" or "deleted at source" where text is gone.

## 5. Owner decisions needed

| # | Decision | Proposed |
|---|---|---|
| R1 | Message text retention | 90 days |
| R2 | Signal retention | Until the owner deletes |
| R3 | Group sender identity | Store nothing |
| R4 | Status for a signal whose source message was deleted | New `SOURCE_DELETED` status |
| R5 | Purge immediately when a source is disabled? | No |
| R6 | Log retention | 30 days |

**Owner sign-off:** ☐ Approved ☐ Approved with changes. Date: ____
