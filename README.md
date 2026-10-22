# BucksLink — Read-only Telegram Signal Observatory

BucksLink (previously referred to as PipSync in early specifications) is a staged, non-executing observatory for explicitly allowlisted Telegram sources, inspired by the publicly documented functionality of the PipSync reference product. **It cannot connect to MT5, submit an order, modify an order, close an order, or call AI services.** It supports a synthetic fixture mode and a PostgreSQL-backed read-only persistence mode; neither performs Telegram authorization.

## Repository layout

- `apps/dashboard` — minimal Next.js read-only status surface.
- `services/api` — localhost read-only HTTP API.
- `services/telegram-listener` — fixture ingestion boundary plus a typed PostgreSQL repository adapter; no Telegram network client yet.
- `services/signal-engine` — pure deterministic parser.
- `packages/contracts` — typed normalized event and signal contracts.
- `database/migrations` — PostgreSQL schema.
- `tests/fixtures` — sanitized synthetic Telegram events.
- `docs` — architecture, security, compliance, data model, decisions and runbooks.

## Setup (PowerShell)

Prerequisites observed on this host: Node.js 20.17.0 and npm 10.8.2. PostgreSQL, Docker and a usable Python runtime were not installed.

```powershell
Copy-Item .env.example .env
npm install
npm test
npm run typecheck
npm run lint
npm run replay:fixtures
npm run dev:api
```

In another terminal, verify `http://127.0.0.1:3001/health`. The dashboard dependency is pinned and can be started after `npm install` with:

```powershell
npm --workspace @pipsync/dashboard run dev
```

Fixture mode is the default. On startup, the API loads the sanitized fixture events into its own in-memory repository, so `GET /api/messages` shows the resulting persisted fixture observation. This replaces the previous isolated replay process.

To use PostgreSQL, create a local database/user, set the following in `.env`, apply the migration command in [docs/runbooks.md](docs/runbooks.md), then start the API:

```dotenv
PIPSYNC_MODE=postgres
DATABASE_URL=postgresql://pipsync:change-me@127.0.0.1:5432/pipsync
```

The PostgreSQL API reads persisted messages using `GET /api/messages?limit=50`. `PUT /api/sources` accepts a validated local source configuration (`telegramChatId`, `displayTitle`, `enabled`) for allowlisting; it does not connect to Telegram or execute a trade. A real listener has not yet been implemented, so real database messages must not be expected until that later, compliance-gated phase.

## PostgreSQL integration tests

The integration suite needs a disposable PostgreSQL database URL whose role can create and drop schemas. It creates a unique schema, applies the migration there, and removes that schema after the tests.

```powershell
$env:PIPSYNC_TEST_DATABASE_URL = 'postgresql://pipsync_test:change-me@127.0.0.1:5432/pipsync_test'
npm run test:integration
```

## Current limitations

- Real Telegram ingestion is not implemented or attempted: Python is unavailable and deployment must pass the documented personal-account gate.
- Telegram API Terms currently block AI/ML processing of Telegram platform data; AI is disabled.
- PostgreSQL runtime wiring and an isolated-schema integration suite are present, but this workspace has no PostgreSQL service, so the migration and integration suite have not been executed here.
- The dashboard is an initial truthful read-only status page, not yet a persisted timeline.

The next task is Phase 1: provision PostgreSQL, implement and integration-test the transactional repository, then install Python/Telethon and add an interactive, local, compliance-gated listener setup.
