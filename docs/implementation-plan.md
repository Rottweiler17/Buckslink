# Phased implementation checklist

*Checkbox state updated 2026-12-17. `[~]` = superseded.*

## Phase 0 — completed in this increment

- [x] Read master specification and inspect workspace/toolchain.
- [x] Review official Telegram terms/API/update documentation.
- [x] Record AI/ML compliance blocker and personal-account gate.
- [x] Establish migration, contracts, deterministic parser and sanitized fixtures.
- [x] Add fixture-only allowlisting, duplicate handling and edit semantics tests.

## Phase 1 — persistence and safe listener

- [x] Provision PostgreSQL and apply migrations 001–005 (local `buckslink` database).
- [x] Implement a transaction-safe PostgreSQL repository adapter with source allowlisting, deduplication and revision writes.
- [x] Select the fixture or PostgreSQL repository at API startup; load fixture events into the API-owned fixture repository.
- [x] Add an isolated-schema PostgreSQL integration suite for allowlisting, duplicates, edits, rollback, listing, concurrency and restart recovery.
- [x] Execute the PostgreSQL integration suite: 16/16 on 2026-12-17, in a throwaway schema inside `buckslink`.
- [~] ~~Install a supported Python runtime and pinned Telethon dependency.~~ Superseded by [ADR-002](decisions/ADR-002-telegram-client-in-node-api.md): GramJS runs in Node.
- [x] Implement authorized-session setup (Milestone 5A: dashboard phone, code and 2FA flow; encrypted session). Codes are entered by the owner and never automated. The owner's real-account verification passed on 2026-12-17.
- [ ] Persist/update recovery checkpoints and bounded reconnect behavior. (Milestone 5B; not approved.)

## Phase 2 — read-only product surface

- [x] Add API runtime validation and authentication/authorization (zod, RBAC, enforced by default).
- [ ] Sanitized **structured** logs and an audit/event log.
- [x] Implement sources, timeline, observations and health dashboard views from persisted data (fixture-fed until ingestion exists).
- [x] Add filtering and empty/error/disconnected states.
- [ ] Accessibility review.

## Phase 3 — interpretation quality

- [ ] Expand only documented deterministic formats; add reply/context ambiguity tests.
- [ ] Add labelled fixture evaluation; retain `UNCLASSIFIED` for unsupported instructions.
- [ ] Do not add AI processing unless a renewed Telegram terms review explicitly permits it.

## Phase 4 — hardening/release

- [ ] Docker Compose, backup/retention/runbooks, dependency/SAST checks and production security review.
- [ ] Recheck compliance and owner source permissions before each real deployment.
- [ ] Keep MT5 work out of this milestone.
