# BucksLink — Handoff Repository Audit (Evidence-Based)

**Date:** 2026-12-16
**Auditor:** Claude (principal engineer role, read-only audit)
**Branch / HEAD:** `development` @ `30343ea`
**Scope:** Repository discovery and verification only. No product code, schema, data or configuration was changed. The only file written is this report.

Evidence labels used throughout:

| Label | Meaning |
|---|---|
| **[SRC]** | Verified by reading source code in this session |
| **[TEST]** | Verified by a test or command executed in this session |
| **[RUN]** | Verified against a live process in this session |
| **[CLAIM]** | Stated in a historical report; not independently re-verified |
| **[UNVERIFIED]** | Not verified; needs a decision or approval to check |

---

## 1. Project Understanding

BucksLink is a Telegram-to-trading-signal *observatory*. It is meant to connect to the owner's personal Telegram account, let the owner pick which channels to trust, turn messages from those channels into structured, versioned signal records using deterministic parsing, validate them against risk rules, and show all of it in an auditable dashboard. Routing to MT5 is a long-term goal that is deliberately absent.

Today the system is a single Node/TypeScript API process plus a Next.js dashboard backed by PostgreSQL. Signal data comes **only from synthetic fixtures**. The newest capability (Milestone 5A) can log in to a real Telegram account and list its channels and groups. It does not read messages.

---

## 2. Architecture Map

### 2.1 Workspaces and packages [SRC]

The root `package.json` declares the workspace globs `apps/*`, `services/*` and `packages/*`. Only `apps/dashboard` has a `package.json`, so **`@pipsync/dashboard` is the only real npm workspace.** The `services/*` and `packages/contracts` folders are plain source folders imported by relative path (for example `../../../packages/contracts/src/auth.js`). All runtime dependencies (`pg`, `telegram`, `zod`, `dotenv`) live in the root package.

| Unit | Path | Nature |
|---|---|---|
| Dashboard | `apps/dashboard` (Next 15.5.28, React 19.0.0) | npm workspace `@pipsync/dashboard` |
| API | `services/api/src/{server,auth,config}.ts` | Single `node:http` server, no framework |
| Signal engine | `services/signal-engine/src/{parser,context-resolver}.ts` | Pure deterministic regex/grammar code |
| Risk engine | `services/risk-engine/src/{risk-evaluator,instruments}.ts` | Pure simulation calculator |
| "Telegram listener" | `services/telegram-listener/src/*` | Holds the repositories (fixture and Postgres), the GramJS adapter, session crypto and fixture replay. **It is not a listener**: nothing subscribes to Telegram updates. |
| Contracts | `packages/contracts/src/*` | Shared TypeScript types |

### 2.2 Runtime topology [SRC]

```
Browser ──► Next.js dashboard (:3000)  ──(server-side proxy routes)──►  API (:3001, node:http)
                                                                          ├─ FixtureObservatoryRepository  (PIPSYNC_MODE=fixture)
                                                                          ├─ PostgresObservatoryRepository (PIPSYNC_MODE=postgres)
                                                                          └─ GramJsTelegramClientAdapter (postgres mode + API id/hash set)
                                                                             else MockTelegramClientAdapter
```

* Repository selection: `services/api/src/server.ts:1108-1113`.
* Adapter selection: `services/api/src/server.ts:281-285`. In postgres mode with Telegram credentials present, the **real GramJS adapter runs inside the API process**.

### 2.3 Architectural drift (important)

`docs/architecture.md` and `docs/decisions/ADR-001-architecture.md` (Accepted) still say Telegram code lives in an isolated **Python/Telethon listener**, that the API is read-only, and that the system "does not connect to Telegram". Milestone 5A moved Telegram MTProto into the **Node API process** using GramJS and added write endpoints. No ADR records or supersedes that decision. `Project.md` §5 also names Python/Telethon.

The milestone numbering also differs. In `Project.md` §16, "Milestone 4" means *isolated MT5 demo execution agents* and "Milestone 5" means multi-account orchestration. The repository reused those numbers for Identity/RBAC (M4) and Telegram discovery (5A). Nobody should read "Milestone 5B" against the master spec's numbering by mistake.

---

## 3. Milestone Status

| Milestone | Status | Basis |
|---|---|---|
| M1: read-only dashboard/observatory | **Complete, with caveats** | [SRC][TEST] The dashboard builds and the proxy routes exist. Signals and messages come from synthetic fixtures. |
| M2: deterministic parsing, context, revisions | **Implemented and unit-tested** | [SRC][TEST] Parser and context-resolver tests pass. The Postgres paths are covered only by the integration suite, which was **not run** (see §7). |
| M3: simulation-only risk engine | **Implemented and unit-tested** | [SRC][TEST] No broker connectivity exists anywhere (grep for MT5/order/HTTP clients found nothing). |
| M4: identity, workspaces, RBAC | **Implemented but disabled at runtime** | [SRC][RUN-config] Auth code exists and is tested with `AUTH_ENFORCED: true`. The effective local configuration has `AUTH_ENFORCED=false`, and the dashboard has no login UI. See §5, finding S1. |
| M5A: Telegram connect and discovery | **Code complete against the mock adapter; never exercised against real Telegram** | [SRC][TEST] Tests use `MockTelegramClientAdapter` only. The plan's invariants are partly unmet (§4.3). |
| M5A security remediation | **Implemented as described, with gaps** | [SRC][TEST] Rate limit: 3/60 min per workspace and per IP. Five-attempt invalidation works. Gaps: S2 (`TRUST_PROXY` parsing) and S6 (concurrency). |
| M5B (message ingestion) | **Not started (correct)** | [SRC] No `addEventHandler`, `getMessages`, `iterMessages` or polling code exists. |

---

## 4. Verified Features

### 4.1 Milestone 5A Telegram flow [SRC]

| Capability | Evidence | Status |
|---|---|---|
| Send code | `server.ts:627-709`; adapter `telegram-client-adapter.ts:53-75` | Real GramJS `client.sendCode`. The pre-auth session and `phoneCodeHash` are encrypted into `flow_state_encrypted`. |
| Verify code | `server.ts:712-844`; adapter `:104-121` | `auth.SignIn`. `SESSION_PASSWORD_NEEDED` leads to `REQUIRES_2FA`. |
| 2FA | adapter `:89-102` | SRP via `computeCheck` and `auth.CheckPassword`. |
| Session encryption | `crypto-session.ts:22-58` | AES-256-GCM with a 12-byte random IV and 16-byte tag. The workspaceId is bound as AAD. Decryption fails closed. Correct. |
| Discovery | adapter `:141-191`; `server.ts:892-948` | `client.getDialogs({ limit: 100 })`, keeping channels and groups only. Rate-limited to one sync per 60 s per workspace. |
| Allowlist | `postgres-repository.ts:741-800` | Selecting a channel upserts `telegram_sources.enabled=true`. Deselecting sets it to false. |
| Disconnect | `server.ts:847-868` | Best-effort `auth.LogOut`, then `DELETE` of the connection row. |
| Attempt cap | `server.ts:725`, `:764-787`; `postgres-repository.ts:630-658` | An atomic `UPDATE … attempt_count+1`. On the 5th failure, status becomes `ERROR` and `flow_state_encrypted` becomes `NULL`. |
| Send-code rate limit | `server.ts:633-675`; `auth.ts:134-172` | In-memory, 3 per 60 min, keyed separately by workspace and by IP. Recorded before the Telegram call. |

### 4.2 Read-only guarantees [SRC]

* No MT5, broker, order or AI/LLM code exists. A grep for `mt5|metatrader|openai|anthropic|axios|sendMessage|getMessages|iterMessages|addEventHandler` matched nothing in `services/` or `packages/`.
* `getDialogs` does return each dialog's top message inside GramJS (this is inherent to `messages.getDialogs`). The adapter discards it and persists metadata only.

### 4.3 Deviations from the approved 5A plan (`docs/milestone-5a-telegram-discovery-plan.md`) [SRC]

| Plan statement | Reality |
|---|---|
| §5.2.1: flow pinned to `(workspace_id, user_id)` | Bound to the workspace only. `telegram_connections` has no `user_id` column. |
| §5.2.2: "masked phone" | The full phone number is stored in plaintext and returned to **VIEWER** role by `GET /api/telegram/connection` (`server.ts:612`). |
| §5.1: `chk_pending_requires_flow` constraint | Not present in migration 004. |
| §1.1.5: selection persisted "within a database transaction" | `selectChannel` runs a separate SELECT and then an upsert, with no transaction (`postgres-repository.ts:742-784`). |
| §8.1: workspace collision invariant | Holds for `upsertSource`. **Broken in `ingest`** (see D1). |

---

## 5. Security Assessment

### Critical / High

**S1 — The API is unauthenticated and grants ADMIN by default, and it is reachable cross-origin (CSRF). [SRC][TEST]**
* `server.ts:195-199`: if `AUTH_ENFORCED` is false **and no `Authorization` header is sent**, every request is treated as `ADMIN` of the default workspace.
* `config.ts:14` defaults `AUTH_ENFORCED` to false. The local `.env` does not set it. **Effective runtime value: `false`** (read through `parseConfiguration`, with only boolean flags printed).
* `server.ts:124-127` defaults CORS to `*`. `readJsonBody` (`server.ts:163-173`) ignores `Content-Type`, so a cross-site `text/plain` POST needs no preflight.
* **Proof:** I ran an ephemeral fixture-mode API on a random port with the mock adapter, then shut it down. With `Origin: https://evil.example`, no auth and a `text/plain` body: `send-code` returned **200**; `GET /api/telegram/connection` returned **200** with `ACAO: *` and the **phone number readable**; `disconnect` returned **200**.
* Impact: any web page the owner visits, and any local process, can trigger Telegram login codes, read the connection and channel list, change the allowlist, or disconnect the account. (Recent browsers may block some public-to-localhost requests, but that protection is not dependable.)
* `docs/security.md` §7 ("CSRF fundamentally mitigated") is **false for the shipped default**.
* Smallest fix (proposal only): fail closed. Either require `AUTH_ENFORCED`, or at minimum reject non-JSON `Content-Type` on mutating routes and replace the default CORS `*` with `http://localhost:3000`. The dashboard would then need either a login flow or a server-side service credential.

**S2 — Boolean env flags parse wrongly: `TRUST_PROXY=false` becomes `true`. [TEST]**
* `config.ts:14` and `config.ts:21` use `z.coerce.boolean()`, which is `Boolean(string)`. I ran it: `TRUST_PROXY=false` gives **`true`**, and `AUTH_ENFORCED=false` gives **`true`**.
* The handoff lists `TRUST_PROXY=false` as a known variable. If anyone adds that line to `.env`, the API will **trust `X-Forwarded-For`**, and an attacker can rotate that header to get around the per-IP send-code limit. (Today the variable is absent, so the default `false` applies and nothing is exposed yet.)
* The tests do not catch this, because they pass real booleans straight to `createObservatoryApi` and bypass `parseConfiguration` (`tests/telegram-discovery.test.ts:268,351`).
* Smallest fix: parse with `z.enum(['true','false','1','0']).transform(...)` and add a config test.

**S3 — Development auth secret in use; dev credentials are seeded and get re-seeded. [SRC][RUN-config]**
* The effective `AUTH_SECRET` is the public default in `config.ts:4`, which is duplicated in `auth.ts:10`. Production mode refuses it, but development tokens can be forged by anyone who can read the repository once `AUTH_ENFORCED` is enabled.
* `003_workspaces_and_rbac.sql:66-71` seeds three accounts with password `Password123!` using one fixed salt. `ON CONFLICT (id) DO UPDATE SET password_hash` **resets changed passwords every time the migration is re-applied**.

### Medium

* **S4:** The role comes from the signed token and is never re-checked against `workspace_members` (`server.ts:236`). Demoting or removing a member takes effect only after the 24-hour token expiry, unless sessions are revoked.
* **S5:** Raw adapter and internal `error.message` text is returned to clients (`server.ts:703-707`, `:841-842`, `:946`, `:978-979`). This includes the `JSON.parse` and decrypt failure text. No secrets are included, but the messages are internal detail.
* **S6:** The attempt check happens before the adapter call (`server.ts:725`). Concurrent sign-in requests can therefore exceed 5 guesses (a TOCTOU race). Each `send-code` also resets `attempt_count` to 0 (`server.ts:693`), so the real ceiling is about 15 guesses per hour per workspace. Telegram's own limits add protection.
* **S7:** `reset-password` keys its rate limit on `socket.remoteAddress` directly instead of `extractClientIp` (`server.ts:505`). This is inconsistent with the rest of the API.
* **S8:** The rate limiter is in-memory, so it resets on restart and is not shared across instances. This is acknowledged in the remediation report.
* **S9:** PostgreSQL listens on `0.0.0.0:5432` and `[::]:5432` [RUN]. Exposure then depends on `pg_hba.conf` and the firewall, which were not inspected.
* **S10:** `docs/milestone-5a-verification-audit-report.md` (Phase 1 checklist) tells the operator to set `TELEGRAM_SESSION_ENCRYPTION_KEY` to the **well-known example key**. The actual key is **not** the default [RUN-config, compared without printing], but the doc should be corrected.

### Verified OK [SRC]

The secret-handling paths are sound:
* scrypt password hashing uses `timingSafeEqual`.
* HMAC signatures are compared in constant time.
* Sessions are revocable in the database.
* `reportStorageFailure` logs only error class and code.
* Codes and 2FA passwords are never persisted or logged.
* Session strings never appear in API responses.
* `.env` is git-ignored (`.gitignore:7`) and has never been committed: `git ls-files` lists only `.env.example`.

---

## 6. Database Assessment

**Not modified. No queries were run against `buckslink` in this session.** Schema status rests on migrations and code [SRC], plus the handoff's read-only check [CLAIM: 11 tables present, `attempt_count` present].

| Finding | Evidence | Severity |
|---|---|---|
| **D1:** `ingest()` is not workspace-scoped. It selects the source with `WHERE telegram_chat_id = $1` and treats `rowCount !== 1` as "not allowlisted". After migration 004, two workspaces can allowlist the same chat, and then **messages are silently dropped for both**. The `workspaceId` argument is ignored. The fixture repository *is* workspace-scoped, so the two implementations disagree. | `postgres-repository.ts:159-164` vs `fixture-repository.ts:136-137` | High (latent until ingestion or multi-workspace use) |
| **D2:** `telegram_sources.workspace_id` is nullable. A NULL row escapes `UNIQUE (workspace_id, telegram_chat_id)`. | `003:54-55`, `004:50` | Low/Medium |
| **D3:** `user_sessions.token_hash` stores the session id, not a token hash. The column name is misleading. | `postgres-repository.ts:467` | Low |
| **D4:** `signal_revisions` has no `UNIQUE (signal_id, revision_number)`. Only an index exists. | `001:53-61`, `002:20` | Low/Medium |
| **D5:** `saveDiscoveredChannels` runs N separate upserts with no transaction and never removes channels the account has left. Disconnect deletes the connection but **leaves the discovered channels and enabled sources** in place. | `postgres-repository.ts:705-739`, `server.ts:862` | Medium (data-retention question) |
| **D6:** No migration ledger (`schema_migrations`) and no runner. Migrations are applied by hand. The setup guide and runbook document only migration 001. | `docs/postgresql-local-setup-guide.md` §2.5, `docs/runbooks.md` | Medium (operational) |
| **D7:** Discovery is capped at the first 100 dialogs. | `telegram-client-adapter.ts:145` | Medium (functional) |
| **D8:** If `CheckPassword` does not return a user, a connection is saved with `telegramUserId '0'`. | `telegram-client-adapter.ts:93-99` | Low |

The schema and queries otherwise agree:
* Column names and types used in the queries match migrations 001-005.
* `chk_connected_requires_session` is present.
* `ON CONFLICT (workspace_id)` matches `uq_telegram_connection_workspace`.
* `ON CONFLICT (workspace_id, telegram_chat_id)` matches `uq_workspace_telegram_source` and `uq_workspace_discovered_channel`.
* Migration 004 needs `gen_random_uuid()`, which requires PostgreSQL 13 or later. Version 16 is reported [CLAIM].

---

## 7. Testing Status (run in this session)

| Command | Result |
|---|---|
| `npm test` | **66/66 pass**, 0 fail, 0 skipped, ~10.5 s [TEST] |
| `npm run typecheck` | **exit 0** [TEST]. Note: the root `tsconfig.json` excludes `apps/dashboard`. The dashboard is type-checked only by `next build`, with `strict: false`. |
| `npm run lint` (`eslint .`) | **exit 0, no output** [TEST] |
| `npm run build` | **exit 0**. 17 static/dynamic entries (`/`, `/_not-found`, 15 API proxy routes) [TEST]. Next warns that its ESLint plugin is not configured. |
| `npm run test:integration` | **NOT RUN, deliberately.** With no `PIPSYNC_TEST_DATABASE_URL` set, it falls back to `DATABASE_URL`, which points at the live `buckslink` database. There it runs `CREATE SCHEMA` and all five migrations, then `DROP SCHEMA … CASCADE` on a random temporary schema. That is a write to your database, and you required approval first. Historical result: 15/15 [CLAIM]. |

Coverage caveats:
* All Telegram tests use the mock adapter. The real GramJS adapter has **zero automated coverage**, which is appropriate, but means it is unverified.
* The Telegram tests run with `AUTH_ENFORCED: true`, while the actual runtime and dashboard run with it false. The tested security model is not the deployed one.

---

## 8. Current Runtime Status [RUN]

| Port | State |
|---|---|
| 3001 (API) | **Not listening.** `GET /health` gives "Unable to connect". The API process described in the handoff is **no longer running**. |
| 3000 (dashboard) | Not listening. No `node.exe` processes are running. |
| 5432 (PostgreSQL) | Listening on `0.0.0.0` and `::` (PID 8056). |

Also note: `/health` hard-codes `telegram: 'not-connected'` (`server.ts:1038`). The earlier health response says nothing about Telegram state.

Effective configuration, read through `parseConfiguration` with booleans and modes only (no values printed):
* `mode=postgres`, `NODE_ENV=development`, `127.0.0.1:3001`
* `AUTH_ENFORCED=false`, `TRUST_PROXY=false` (unset), `CORS=*`
* `AUTH_SECRET` is the default; the session key is not the default
* Telegram id and hash are set, so the **real GramJS adapter would be used**

---

## 9. Known Technical Debt (concrete)

1. **Dashboard proxies are inconsistent.**
   * The `sources`, `messages`, `signals` and `simulation/*` proxies do not forward `Authorization`. They will all return 401 once auth is enforced. The Telegram proxies do forward it.
   * Two env names are used for the upstream: `API_URL` and `PIPSYNC_API_URL`.
   * There is no login UI anywhere in `page.tsx`.
2. **Dashboard 2FA and cancel bugs.**
   * The 2FA form has no code field, yet `sign-in` requires `code` (`server.ts:60`, `page.tsx:427`). After a page reload in `REQUIRES_2FA`, `tgCode` is empty, so 2FA cannot be completed. The user has to restart the flow.
   * "Cancel" (`page.tsx:1521`, `:1554`) only changes local state. The server stays `PENDING_AUTH`, and the 5-second auto-refresh restores the step.
   * `attemptsRemaining` is never shown, although the audit report's checklist expects it.
3. **`page.tsx` is a single 1,776-line component.** `DEFAULT_SOURCES` hard-codes synthetic sources as the initial UI state (`page.tsx:145-148`).
4. **Documentation drift.**
   * `feature-matrix.md` still says auth, risk, context resolution and signal persistence are not implemented.
   * `functional-parity-roadmap.md` names M4 as next.
   * `runbooks.md` says the Telegram session procedure is "not yet implemented".
   * Architecture and ADR-001 describe Python/Telethon (see §2.3).
   * `compliance.md` was last reviewed for M4 and does not mention GramJS or the 5A personal-account login.
5. **Stray untracked empty files at the repository root:** `-Include`, `Get-ChildItem`, `Select-Object`. These are artefacts of a mistyped PowerShell command. Safe to delete, but I have left them for you to decide.
6. **`npm run replay:fixtures` in postgres mode writes synthetic data into the real `buckslink` database.** This is by design, but worth knowing.

---

## 10. Next Recommended Action

**One step: close S1 and S2 (fail-closed local API) before any real Telegram connection test.** This is a hardening fix inside the approved M4/M5A scope, not new scope.

Why first: the next planned step is a real Telegram login. With today's defaults, the moment a real session exists, any web page or local process can read or modify the connection, or log the account out, with no authentication. Testing a real account on top of that is the wrong order.

Proposed smallest change set (awaiting approval; nothing has been implemented):
1. `config.ts`: strict boolean parsing for `AUTH_ENFORCED` and `TRUST_PROXY`, plus a config test that proves `"false"` gives `false`.
2. `server.ts`:
   * Reject mutating requests whose `Content-Type` is not `application/json`.
   * Change the default `CORS_ALLOWED_ORIGINS` to `http://localhost:3000`, so the default is no longer `*`.
   * Add tests for both changes.
3. Decide (your call) how the dashboard authenticates. Option A: enable `AUTH_ENFORCED` and add a minimal login screen, with token forwarding in all proxies. Option B: keep anonymous local mode but bind it to the dashboard origin only. **Option A matches the M4 design; B is smaller.**

No migration, no new dependency, no behaviour change for the tested `AUTH_ENFORCED: true` path.

Decisions needed from you before anything else:
* Approve or redirect the step above.
* Approve running `npm run test:integration`, preferably against a separate disposable database or role via `PIPSYNC_TEST_DATABASE_URL`, not against `buckslink`.
* Whether D1 (workspace-scoped `ingest`) should be fixed now or tracked for M5B.
* Whether to write ADR-002 recording the GramJS-in-API decision, and to re-baseline milestone numbering against `Project.md`.
