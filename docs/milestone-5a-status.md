# Milestone 5A — Status & Close-Out Checklist

*Updated 2026-12-17. Milestone 5A: Telegram account connection and channel discovery, read-only.*

**Overall: ✅ CLOSED (2026-12-17).** Code complete, tests green, and real-account verification passed.

**Real-account verification**
* **Reported by the owner** on 2026-12-17: every step worked without error. The steps were connect, 2FA (where applicable), sync, allowlist, disconnect, and the session gone from Telegram → Devices.
* **Corroborated by a read-only database check** (counts only):
  * no `telegram_connections` rows remain, so no session or flow ciphertext is left;
  * 0 discovered channels;
  * 3 sources disabled at the time of the disconnect;
  * 2 older, non-discovered sources untouched and still enabled.
* That matches the designed disconnect behaviour.

---

## 1. Done (evidence)

| Item | Evidence |
|---|---|
| Phone, code and 2FA login with an encrypted session | `services/api/src/server.ts`, `telegram-client-adapter.ts`, `crypto-session.ts`; tests in `tests/telegram-discovery.test.ts` and `tests/telegram-login-flow.test.ts` |
| Rate limits (3 code requests per hour, per workspace and per IP) and the 5-attempt cap | Same, plus the Postgres integration test for `attempt_count` |
| 2FA completes after a reload; Cancel works on the server | [telegram-login-flow-fixes-completion-report.md](telegram-login-flow-fixes-completion-report.md) |
| No new login while connected; disconnect cleanup; masked phone; discovery cap of 1,000 with truncation reporting | [milestone-5a-defect-fixes-completion-report.md](milestone-5a-defect-fixes-completion-report.md) |
| Auth enforced; CSRF guards; dashboard sign-in | [auth-hardening-and-login-completion-report.md](auth-hardening-and-login-completion-report.md) |
| Test baseline | `npm test` 82/82 and `npm run test:integration` 16/16 (2026-12-17); typecheck, lint and build clean |
| Docs aligned | [ADR-002](decisions/ADR-002-telegram-client-in-node-api.md), architecture, data model, feature matrix, roadmap, runbooks, setup guide, compliance §6 |

## 2. Remaining to close 5A

| # | Item | Owner | Status |
|---|---|---|---|
| 1 | `AUTH_SECRET` set; seeded admin password changed | Owner | ✅ Done 2026-12-17 |
| 2 | **Real-account test**: connect, 2FA (if enabled), sync, allowlist, disconnect, then confirm the session is gone in Telegram → Devices | Owner | ✅ Passed 2026-12-17 (owner-reported, DB-corroborated) |
| 3 | Fix any issue found in #2 | Claude | ✅ None reported |

## 3. Open decisions (owner)

These are not blockers for closing 5A, but each needs an answer.

1. **Phone number at rest.** Keep it plaintext (it is masked for non-admins in the API), or encrypt it? Encrypting needs a data migration.
2. **Channels the account has left.** Should a sync remove them from the directory? If one was allowlisted, should its source also be disabled?
3. **Discovery cap.** Is 1,000 dialogs per sync right?
4. **Remaining audit findings.** Should these be scheduled?
   * **S4:** a member's role is read from the token, not re-checked against membership.
   * **S5:** raw error messages are returned to clients.
   * **S6:** a concurrency race in the 5-attempt cap.
   * **D2:** `telegram_sources.workspace_id` is nullable.
   * **D3:** `user_sessions.token_hash` stores the session ID, not a hash.
   * **D4:** `signal_revisions` has no unique constraint on revision number.
   * **D6:** there is no migration runner or ledger.
   * No password-change or user-management UI.

## 4. Gate for the next milestone (if 5B, message ingestion, is chosen)

1. ~~5A is closed (§2).~~ ✅ Done 2026-12-17.
2. ~~The formal Telegram API Terms re-review is recorded.~~ ✅ Signed off 2026-12-17.
3. ~~An ADR records the ingestion worker boundary.~~ ✅ ADR-003 accepted 2026-12-17.
4. ~~**Fix D1:** PostgreSQL `ingest()` must be workspace-scoped.~~ ✅ Done 2026-12-17 ([report](hardening-d1-s4-s5-s6-completion-report.md)).
5. ~~A data-retention policy covers message content.~~ ✅ Approved 2026-12-17.

**All 5B entry gates are met.** Starting 5B implementation still needs the owner's explicit go-ahead.
