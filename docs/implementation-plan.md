# Phased implementation checklist

## Phase 0 — completed in this increment

- [x] Read master specification and inspect workspace/toolchain.
- [x] Review official Telegram terms/API/update documentation.
- [x] Record AI/ML compliance blocker and personal-account gate.
- [x] Establish migration, contracts, deterministic parser and sanitized fixtures.
- [x] Add fixture-only allowlisting, duplicate handling and edit semantics tests.

## Phase 1 — persistence and safe listener

- [ ] Provision PostgreSQL and apply migration in a disposable development database.
- [x] Implement a transaction-safe PostgreSQL repository adapter with source allowlisting, deduplication and revision writes.
- [x] Select the fixture or PostgreSQL repository at API startup; load fixture events into the API-owned fixture repository.
- [x] Add an isolated-schema PostgreSQL integration suite for allowlisting, duplicates, edits, rollback, listing, concurrency and restart recovery.
- [ ] Execute the PostgreSQL integration suite against a disposable PostgreSQL service.
- [ ] Install a supported Python runtime and pinned Telethon dependency.
- [ ] Implement local authorized-session setup after the deployment compliance gate; never automate codes or paste credentials.
- [ ] Persist/update recovery checkpoints and bounded reconnect behavior.

## Phase 2 — read-only product surface

- [ ] Add API runtime validation, authentication/authorization and sanitized structured logs.
- [ ] Implement sources, timeline, observations and health dashboard views from persisted data.
- [ ] Add filtering, empty/error/disconnected states and accessibility review.

## Phase 3 — interpretation quality

- [ ] Expand only documented deterministic formats; add reply/context ambiguity tests.
- [ ] Add labelled fixture evaluation; retain `UNCLASSIFIED` for unsupported instructions.
- [ ] Do not add AI processing unless a renewed Telegram terms review explicitly permits it.

## Phase 4 — hardening/release

- [ ] Docker Compose, backup/retention/runbooks, dependency/SAST checks and production security review.
- [ ] Recheck compliance and owner source permissions before each real deployment.
- [ ] Keep MT5 work out of this milestone.
