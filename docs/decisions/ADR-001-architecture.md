# ADR-001: Modular monolith with an isolated listener

**Status:** Accepted — 2026-10-22. **Superseded in part by [ADR-002](ADR-002-telegram-client-in-node-api.md) (2026-12-17):** Telegram code now runs in the Node API via GramJS, not in a Python/Telethon listener, and the API is no longer read-only. The remaining decisions (workspace monorepo, PostgreSQL as source of truth, no Redis, deterministic parsing, no AI) still stand.

## Context

BucksLink (formerly referred to as PipSync) needs a dashboard, a Node/TypeScript API, a Python Telethon listener, PostgreSQL persistence and a deterministic parser without prematurely adding distributed infrastructure or trade execution.

## Decision

Use a workspace monorepo. Keep the dashboard and REST API in TypeScript; keep Telegram-specific code isolated in a Python listener boundary; share versioned contracts; use PostgreSQL as the durable source of truth. Start with direct database writes and no Redis. Expose read-only API endpoints only. Implement parsing as a pure deterministic module before any other interpretation strategy.

The first runnable increment is fixture-only because this host has no usable Python runtime and real Telegram connectivity has not passed its deployment gate. The current Telegram terms also block AI/ML processing, so no AI module is included.

## Consequences

This yields testable ingestion semantics and a database migration now, while real listener persistence, authentication and dashboard data views remain explicitly staged. It avoids hidden trading capability and makes future MT5 isolation possible without coupling it to ingestion.
