# BucksLink — Telegram Signal Observatory

BucksLink (formerly PipSync in early specifications) is a staged Telegram signal observatory.

**What it does today**
* Connects a personal Telegram account.
* Discovers its channels and groups.
* Lets an admin allowlist channels.
* Interprets signals deterministically and validates them with a simulation-only risk engine.
* Shows everything in a dashboard that requires sign-in.

**What it does not do**
* **Read Telegram messages.** Signal data comes from synthetic fixtures until Milestone 5B is approved.
* **Trade.** It cannot connect to MT5, place, modify or close an order, or call AI services.

Master specification: [`Project.md`](Project.md). Current architecture: [`docs/architecture.md`](docs/architecture.md). Milestone status: [`docs/milestone-5a-status.md`](docs/milestone-5a-status.md).

## Repository layout

| Path | Contents |
|---|---|
| `apps/dashboard` | Next.js dashboard (the only npm workspace) with server-side proxy routes and cookie sessions |
| `services/api` | Node `http` API: auth/RBAC, Telegram connection and discovery, sources, signals, simulation |
| `services/telegram-listener` | Fixture and PostgreSQL repositories, the GramJS Telegram adapter (plus a mock), and session encryption. Despite the name, it is not yet a listener. |
| `services/signal-engine` | Deterministic parser and context resolver |
| `services/risk-engine` | Simulation-only risk evaluator |
| `packages/contracts` | Shared TypeScript types |
| `database/migrations` | PostgreSQL migrations 001–005, applied in order |
| `tests` | Unit tests; `tests/integration` holds the PostgreSQL tests; `tests/fixtures` holds synthetic events |
| `docs` | Architecture, ADRs, security, compliance, data model, runbooks and reports |

## Setup (PowerShell, Windows)

Requires Node.js 20.17.0. PostgreSQL is needed for postgres mode.

```powershell
Copy-Item .env.example .env
npm install
npm test
npm run typecheck
npm run lint
```

**Fixture mode** (default; synthetic data and a mock Telegram client):

```powershell
npm run dev:api
```
```powershell
npm run dev --workspace @pipsync/dashboard
```

Open `http://localhost:3000` and sign in with a seeded synthetic account (see [runbooks](docs/runbooks.md#dashboard-sign-in-added-2026-12-17)).

**Postgres mode.**
1. Follow [`docs/postgresql-local-setup-guide.md`](docs/postgresql-local-setup-guide.md) to create the database and apply all five migrations.
2. Set `PIPSYNC_MODE=postgres`, `DATABASE_URL` and a private `AUTH_SECRET` in `.env`. The API refuses to start without the secret.
3. Change the seeded admin password before connecting Telegram.
4. Follow [Telegram account connection](docs/runbooks.md#telegram-account-connection-milestone-5a).

## Tests

| Command | What it runs |
|---|---|
| `npm test` | Unit and API tests (mock Telegram client, synthetic data) |
| `npm run test:integration` | PostgreSQL tests in a throwaway schema. Uses `PIPSYNC_TEST_DATABASE_URL`, falling back to `DATABASE_URL`. |
| `npm run build` | Dashboard production build |

## Current limitations

- No Telegram message ingestion (Milestone 5B; not approved). The dashboard's signals and messages are synthetic.
- The real Telegram connection has not yet been verified with a live account.
- Telegram API Terms block AI/ML processing of Telegram data, so AI is disabled.
- Rate limits are in-memory, so it runs as a single API instance only.
- There is no migration runner, no audit log, and no UI for changing passwords or managing users.
