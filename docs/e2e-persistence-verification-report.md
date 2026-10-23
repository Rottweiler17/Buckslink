# BucksLink End-to-End PostgreSQL Persistence Verification Report

**Date**: 2026-10-23T00:53:30+05:30  
**Repository Branch**: `development`  
**Execution Environment**: Local Windows Dev (PostgreSQL 18.x on port 5432)  
**Overall Status**: **PASSED (100% Verified)**  

---

## 1. Executive Summary

This report documents the final end-to-end (E2E) persistence and resilience verification of the **BucksLink** observatory platform. All operations were validated against the live, local PostgreSQL instance (`buckslink` database with user `buckslink_dev`), confirming that:
- The running API strictly relies on the PostgreSQL repository configured in `.env`.
- Synthetic signals ingested via the supported replay pipeline persist into `telegram_messages` and record revisions into `message_revisions`.
- Both the live API (`http://127.0.0.1:3001`) and the Next.js dashboard (`http://localhost:3000`) serve persisted observations.
- All messages, revision histories, and source allowlist configurations survive a complete shutdown and restart of both services.
- Full verification passed across unit tests (17/17), PostgreSQL integration tests (5/5), typechecking, linting, and production build.

---

## 2. E2E Verification Workflow & Exact Commands

### Step 1: Verification of Active PostgreSQL Configuration
- **Objective**: Confirm the API uses the PostgreSQL repository configured in `.env`.
- **Command**:
  ```bash
  node -e "fetch('http://127.0.0.1:3001/health').then(r => r.json()).then(console.log)"
  ```
- **Output**:
  ```json
  {
    "status": "ok",
    "mode": "postgres",
    "telegram": "not-connected",
    "storage": "ready"
  }
  ```
- **Result**: Confirmed. `mode: "postgres"` and `storage: "ready"`.

---

### Step 2: Synthetic Signal Ingestion via Supported Path
- **Objective**: Ingest synthetic fixture events into the PostgreSQL repository using the official replay path without contacting Telegram.
- **Command**:
  ```bash
  npm run replay:fixtures
  ```
- **Output**:
  ```
  > pipsync@0.1.0 replay:fixtures
  > tsx services/telegram-listener/src/replay.ts

  {"messageId":"1","signal":{"schemaVersion":1,"classification":"OBSERVED","entry":{"type":"UNKNOWN","price":"4185"},"takeProfits":["4178"],"warnings":["Entry price is present, but wording does not establish MARKET, LIMIT, or STOP."],"parsingMethod":"deterministic-v1","evidence":{"telegramMessageId":"1","spans":["SELL XAUUSD @ 4185","SL 4193","TP 4178"]},"instrument":"XAUUSD","direction":"SELL","stopLoss":"4193"}}
  ```
- **Result**: Ingestion completed cleanly. Fixture chat `10001` was upserted, and synthetic messages were ingested into PostgreSQL. Non-allowlisted chat `99999` was rejected by policy.

---

### Step 3: Retrieval via Live API and Next.js Dashboard
- **Live API Endpoint (`GET http://127.0.0.1:3001/api/messages?limit=10`)**:
  ```bash
  node -e "fetch('http://127.0.0.1:3001/api/messages?limit=10').then(r => r.json()).then(d => console.log(JSON.stringify(d, null, 2)))"
  ```
  **Output**: Returned persisted observation with `id: "d443b0e1-4521-40c2-bdfd-120f9bcd7e78"`, `telegramMessageId: "1"`, `instrument: "XAUUSD"`, `direction: "SELL"`, `stopLoss: "4193"`, `takeProfits: ["4178"]`, and `editedAt: "2026-10-22T10:02:00.000Z"`.
- **Dashboard Proxy Endpoint (`GET http://localhost:3000/api/messages?limit=10`)**:
  ```bash
  node -e "fetch('http://localhost:3000/api/messages?limit=10').then(r => r.json()).then(d => console.log(d.length, d[0].signal.instrument))"
  ```
  **Output**: `1 XAUUSD`.
- **Result**: Confirmed. Data is read live from the PostgreSQL database through both the backend API and Next.js frontend proxy.

---

### Step 4: Revision History Verification in PostgreSQL
- **Objective**: Verify that edits generate distinct revision snapshots in `message_revisions`.
- **SQL Verification**:
  ```sql
  SELECT m.telegram_message_id, r.revision_number, r.content_snapshot, r.edited_at, r.created_at
  FROM message_revisions r
  JOIN telegram_messages m ON m.id = r.message_id
  WHERE m.telegram_message_id = '1'
  ORDER BY r.revision_number ASC;
  ```
- **Direct Database Query Output**:
  ```json
  [
    {
      "telegram_message_id": "1",
      "revision_number": 1,
      "content_snapshot": "SELL XAUUSD @ 4185\nSL 4193\nTP1 4178\nTP2 4170",
      "edited_at": null,
      "created_at": "2026-10-22T19:15:32.451Z"
    },
    {
      "telegram_message_id": "1",
      "revision_number": 2,
      "content_snapshot": "SELL XAUUSD @ 4185\nSL 4193\nTP1 4178",
      "edited_at": "2026-10-22T10:02:00.000Z",
      "created_at": "2026-10-22T19:15:32.477Z"
    }
  ]
  ```
- **Result**: Confirmed. Revision history is maintained transactionally.

---

### Step 5: Source Allowlist Modification
- **Objective**: Modify allowlist configuration via live API.
- **Commands**:
  ```bash
  # Upsert source 20002
  node -e "fetch('http://localhost:3000/api/sources', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ telegramChatId: '20002', displayTitle: 'Live E2E Verification Source', enabled: true }) }).then(r => r.json()).then(console.log)"

  # Update source 10001
  node -e "fetch('http://127.0.0.1:3001/api/sources', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ telegramChatId: '10001', displayTitle: 'Synthetic Gold Signals (Allowlist Modified)', enabled: true }) }).then(r => r.json()).then(console.log)"
  ```
- **Result**: Both sources recorded in PostgreSQL `telegram_sources` table.

---

### Step 6: Full Restart Resilience Verification
- **Objective**: Terminate API and Dashboard servers completely, restart them, and verify that all data, revision history, and source configurations persist.
- **Shutdown Command**:
  ```powershell
  Stop-Process -Id 13788, 23424 -Force
  ```
- **Verification of Port Release**: Ports 3001 and 3000 were verified completely closed.
- **Relaunch**:
  - API Server: `npm run dev:api` (port 3001)
  - Dashboard Server: `npm --workspace @pipsync/dashboard run dev` (port 3000)
- **Post-Restart Checks**:
  1. **Health**:
     `GET http://127.0.0.1:3001/health` -> `200 OK` (`status: "ok", mode: "postgres", storage: "ready"`)  
     `GET http://localhost:3000/api/health` -> `200 OK` (`status: "ok", mode: "postgres", storage: "ready"`)
  2. **Message Persistence**:
     `GET http://localhost:3000/api/messages` -> `200 OK` (Message `1` with revised XAUUSD content preserved).
  3. **Revision History**:
     `message_revisions` retains both revision 1 and revision 2.
  4. **Allowlist State**:
     `SELECT telegram_chat_id, display_title, enabled FROM telegram_sources` retains `Synthetic Gold Signals (Allowlist Modified)` and `Live E2E Verification Source`.
- **Result**: Confirmed 100% restart resilient.

---

## 3. Test Suites, Typecheck, Linter, and Build

The following commands distinguish **isolated database integration testing** from **full application end-to-end verification**:

| Verification Category | Command Executed | Result | Duration / Scope |
| :--- | :--- | :--- | :--- |
| **Unit & Contract Suite** | `npm test` | **17 / 17 passed** | 1332 ms (parser, ingestion, config, API, dashboard contract) |
| **PostgreSQL Integration Suite** | `node -e "require('dotenv').config(); ... tsx --test tests/integration/postgres-repository.test.ts"` | **5 / 5 passed** | 1112 ms (real disposable schema in local PostgreSQL) |
| **TypeScript Typecheck** | `npm run typecheck` | **0 errors (Exit 0)** | Full workspace check (`tsc --noEmit -p tsconfig.json`) |
| **ESLint Validation** | `npm run lint` | **0 errors (Exit 0)** | Full workspace linting (`eslint .`) |
| **Next.js Production Build** | `npm run build` | **0 errors (Exit 0)** | Static page optimization & SSR bundles generated |

### Clarification: Database Integration Tests vs. Application E2E
- **Database Integration Tests (`tests/integration/postgres-repository.test.ts`)**:
  - Run directly against PostgreSQL using disposable random schemas (`pipsync_it_<uuid>`).
  - Directly test `PostgresObservatoryRepository` methods: transactions, concurrency locking (`FOR UPDATE`), duplicate detection, constraint rollbacks, and schema teardown.
- **Application End-to-End Verification (Runtime E2E)**:
  - Validates the actual running Node.js HTTP server (`services/api`), Next.js 15 proxy routes (`apps/dashboard`), browser dashboard contract, live environment variables (`.env`), CORS preflight, and persistence across process lifecycle restarts.

---

## 4. Defects Discovered and Resolved

During this verification, two minor integration defects were discovered and corrected:

1. **Workspace ESLint `tsconfigRootDir` Resolution**:
   - *Defect*: Running `next build` inside `apps/dashboard` failed during linting because `./apps/dashboard/tsconfig.json` was resolved relative to the sub-package directory, yielding `apps/dashboard/apps/dashboard/tsconfig.json`.
   - *Resolution*: Updated `eslint.config.mjs` to define `tsconfigRootDir: rootDir` using `path.dirname(fileURLToPath(import.meta.url))` so project paths resolve consistently from any working directory.
2. **Replay Script Multi-Repository Awareness**:
   - *Defect*: `services/telegram-listener/src/replay.ts` was hardcoded to `FixtureObservatoryRepository`, ignoring `PIPSYNC_MODE=postgres`.
   - *Resolution*: Updated `replay.ts` to instantiate `PostgresObservatoryRepository` when `PIPSYNC_MODE === 'postgres'`, allowing `npm run replay:fixtures` to populate the active PostgreSQL database and close pool connections cleanly.

---

## 5. Security and Compliance Invariant Checklist

- [x] **No MT5 / Broker SDK APIs**: No trading execution logic, broker SDKs, or order-routing paths exist in the codebase.
- [x] **No AI Processing of Telegram Content**: No AI/LLM models process Telegram text; signal classification remains deterministic v1 (`parseSignal`).
- [x] **No Live Telegram Credentials**: The Telegram listener remains unauthenticated and disconnected pending the formal compliance review gate.
- [x] **No Leaked Secrets**: Database credentials and URLs are excluded from logs, error payloads, and repository commits.
- [x] **Read-only Observatory**: Milestone 1 remains strictly an observatory.

---

## 6. Current Status & Approval Request

With all end-to-end persistence checks passing and the codebase cleanly passing `npm test`, `npm run test:integration`, `npm run typecheck`, `npm run lint`, and `npm run build`, **Milestone 1 is complete and verified**.

Awaiting user approval before proceeding to **Milestone 2 (Signal Interpretation, Context Resolution, & Persistent Observation Storage)**.
