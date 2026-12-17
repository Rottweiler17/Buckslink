# ADR-002: Telegram MTProto client (GramJS) runs inside the Node API

**Status:** Accepted, recorded retroactively on 2026-12-17. Milestone 5A shipped this decision before it was written down.
**Supersedes in part:** [ADR-001](ADR-001-architecture.md). ADR-001's "isolated Python/Telethon listener" boundary and its "read-only API endpoints only" rule no longer describe the system.

## Context

ADR-001 (2026-10-22) placed all Telegram code in a separate **Python/Telethon listener**. The API was read-only and nothing connected to Telegram. It chose that boundary partly because no usable Python runtime existed on the development host.

Milestone 5A (Telegram account connection and channel discovery) was then built in TypeScript:

* `services/telegram-listener/src/telegram-client-adapter.ts`: `GramJsTelegramClientAdapter`, built on `telegram@2.26.22` (GramJS), behind the `ITelegramClientAdapter` interface. A `MockTelegramClientAdapter` is used in all automated tests.
* `services/api/src/server.ts` builds the GramJS adapter **in the API process** when `PIPSYNC_MODE=postgres` and `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` are set. Otherwise it uses the mock.
* The API gained state-changing, ADMIN-only endpoints under `/api/telegram/*`: send-code, sign-in, cancel, disconnect, channel sync and channel select. `/api/sources` (PUT) already existed.

No document recorded this change, so the architecture docs described a system that did not exist.

## Decision

1. **Telegram MTProto runs in the Node API process via GramJS.** It sits behind `ITelegramClientAdapter`, so a different implementation (for example a separate worker, or Telethon) can replace it without touching routes.
2. **Milestone 5A is short-lived and request-scoped.**
   * Each operation opens a client, performs one action and disconnects: send code, sign in, check the 2FA password, list dialogs, log out.
   * There are **no** update handlers, no background connection and no message polling.
   * Dialog listing reads metadata only. GramJS returns each dialog's top message inside the API response; it is discarded and never stored.
3. **Session material is encrypted at rest.**
   * Pre-auth flow state and the authorized session string are stored only as AES-256-GCM ciphertext.
   * The key is `TELEGRAM_SESSION_ENCRYPTION_KEY`, and the workspace ID is bound as associated data.
   * Neither is returned by any API response or written to logs.
4. **Mutating Telegram endpoints require an authenticated ADMIN.** Authentication is enforced by default, and postgres mode refuses to start without it (see [`../security.md`](../security.md)).

## Consequences

**Positive**
* One language and one runtime. The Python runtime is no longer required.
* The adapter interface keeps the Telegram library replaceable, and tests never contact Telegram.

**Negative / risks**
* **The API process now holds Telegram credentials and decrypted session strings in memory during requests.** A compromise of the API is a compromise of the Telegram account. This raises the bar for API hardening and authentication, which is why authentication is now mandatory in postgres mode.
* **Continuous ingestion (Milestone 5B) must not simply be added to the API process.** A long-lived MTProto connection with update handling, reconnects and checkpoints belongs in a separate worker process. 5B needs its own ADR that decides:
  * the worker boundary;
  * how the worker gets the session (shared key versus a narrower grant);
  * how it writes to PostgreSQL.
* **Rate limiting for Telegram auth is in-memory** (per process). It is not shared across multiple API instances.

## Milestone numbering note

This repository's milestone numbers do **not** match `Project.md` §16. That section defines M2 as interpretation, M3 as risk/simulation, M4 as MT5 demo execution, M5 as multi-account and M6 as live.

The repository used **M4 for identity/RBAC** and **M5A for Telegram connection/discovery**. Neither number authorizes MT5 or execution work. Any "Milestone 5B" is defined only by an owner-approved plan, not by `Project.md` numbering.
