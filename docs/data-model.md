# Data model

*Updated 2026-12-22. Source of truth: `database/migrations/001`–`008`, applied in numeric order. `npm run db:status` shows the applied state. The runner's own table, `schema_migrations`, exists only after `db:record` or `db:migrate` has run (see [results-r-and-migration-runner-report.md](results-r-and-migration-runner-report.md)).*

## Tables (13)

| Table | Migration | Purpose | Key constraints |
| --- | --- | --- | --- |
| `telegram_sources` | 001; 003 adds `workspace_id`; 004 changes uniqueness; 008 requires `workspace_id` | Chats allowlisted for monitoring, per workspace | `UNIQUE (workspace_id, telegram_chat_id)`; `enabled` defaults false; `workspace_id` is required |
| `telegram_messages` | 001; 007 adds `deleted_at_source`, `content_purged_at` and a `received_at` index | Current logical message state | `UNIQUE (source_id, telegram_message_id)`; FK to `telegram_sources` |
| `message_revisions` | 001; 007 adds `content_purged_at` | Immutable content snapshots for original and edit events | `UNIQUE (message_id, revision_number)` |
| `signals` | 001; 002 adds `last_action_type`, `related_message_ids`; 007 adds the `SOURCE_DELETED` status and an `updated_at` index | Parsed signal root and current lifecycle state | `lifecycle_status` enum: OBSERVED, AMBIGUOUS, UNCLASSIFIED, ACTIVE, MODIFIED, CLOSED, CANCELLED, SOURCE_DELETED; `stop_loss NUMERIC(20,8)`; no executable fields |
| `signal_revisions` | 001; 002 adds `revision_number`, `action_type`; 008 adds uniqueness | Versioned deterministic interpretation, uncertainty and explanation | FK to signal and source message; `UNIQUE (signal_id, revision_number)` |
| `workspaces` | 003 | Tenants | `UNIQUE (slug)`; seeded `default` (`00000000-…-0001`) |
| `users` | 003 | Accounts (scrypt password hashes) | `UNIQUE (email)`; three development users seeded |
| `workspace_members` | 003 | Membership and role | `UNIQUE (workspace_id, user_id)`; `role` enum VIEWER, OPERATOR, ADMIN |
| `user_sessions` | 003 | Server-side session records for bearer tokens (revocation, expiry) | `token_hash UNIQUE`. **Note:** this column currently stores the session ID, not a token hash. |
| `telegram_connections` | 004; 005 adds `attempt_count`; 006 adds the worker `ingest_*` and MTProto `update_*` columns | One Telegram account connection or pending login per workspace | `UNIQUE (workspace_id)`; status check (PENDING_AUTH, REQUIRES_2FA, CONNECTED, DISCONNECTED, ERROR); `CONNECTED` requires `session_encrypted` |
| `telegram_ingest_state` | 006 | Per-source ingestion checkpoint for the 5B worker: last message ID and time, `channel_pts`. **No content.** | PK and FK `source_id` → `telegram_sources` (`ON DELETE CASCADE`) |
| `telegram_ingest_gaps` | 006 | Missed periods beyond the 24 h / 500-message catch-up limit; pruned after 90 days | Range, reason and count checks; indexed for pruning |
| `telegram_discovered_channels` | 004 | Channel and group directory from the last sync | `UNIQUE (workspace_id, telegram_chat_id)`; `chat_type` in channel, supergroup, group |

## Sensitive columns

| Column | Content | Protection |
| --- | --- | --- |
| `telegram_connections.session_encrypted` | Authorized MTProto session | AES-256-GCM, workspace ID as associated data |
| `telegram_connections.flow_state_encrypted` | Pre-auth session and phone code hash | AES-256-GCM. Wiped on success, expiry, cancel or the 5th failed attempt |
| `telegram_connections.phone_number` | Phone number | **Plaintext at rest.** The API masks it for non-ADMIN roles. Encrypting it at rest is an open owner decision. |
| `users.password_hash` | scrypt hash | Never returned by the API |

## Lifecycle rules

* **Sources are never deleted** by the application. Stored messages and signals reference them. Disconnect sets `enabled = false` on the sources that came from the account's discovered directory.
* Prices and directions are never invented. Absence or uncertainty is represented by nullable fields and the `UNCLASSIFIED` / `AMBIGUOUS` status.

## Not yet modelled

Account, risk-profile, trade-intent, execution-attempt, broker-order, broker-position and audit-event tables are future work. Each needs its own approved milestone, and they must not be added as a route to live trading.
