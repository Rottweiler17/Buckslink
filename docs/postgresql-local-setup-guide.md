# PostgreSQL Local Setup & Migration Guide for BucksLink

**Target Audience:** Beginner / Local Development  
**Operating System:** Windows  
**PostgreSQL Version:** 18.x (as detected in psql shell)  
**Safety Scope:** Strictly Local Development · Read-Only Observatory Mode  

---

## 1. Context & Architecture Inspection

We inspected the repository before providing these steps:
- **Migration Contract:** [database/migrations/001_initial_observatory.sql](file:///d:/Trading/PipSync/database/migrations/001_initial_observatory.sql) creates:
  - `telegram_sources`: allowlisted source configuration.
  - `telegram_messages`: message storage with unique constraint `(source_id, telegram_message_id)`.
  - `message_revisions`: immutable revision history for edits.
  - `signals` & `signal_revisions`: structured signal interpretations.
- **Repository Adapter:** [services/telegram-listener/src/postgres-repository.ts](file:///d:/Trading/PipSync/services/telegram-listener/src/postgres-repository.ts) requires a standard PostgreSQL connection URI string (`postgresql://user:password@host:port/database`).
- **Configuration Contract:** [services/api/src/config.ts](file:///d:/Trading/PipSync/services/api/src/config.ts) requires `PIPSYNC_MODE=postgres` and `DATABASE_URL` when running outside fixture mode.
- **Integration Test Contract:** [tests/integration/postgres-repository.test.ts](file:///d:/Trading/PipSync/tests/integration/postgres-repository.test.ts) requires `PIPSYNC_TEST_DATABASE_URL` with permissions to `CREATE SCHEMA` and `DROP SCHEMA`.

---

## 2. Step-by-Step SQL Instructions (Run inside your open `psql` window)

In your open `SQL Shell (psql)` terminal showing `postgres=#`:

### Step 2.1: Create Dedicated Database User
Choose a secure password and replace `<YOUR_PASSWORD>`:
```sql
CREATE USER buckslink_dev WITH PASSWORD '<YOUR_PASSWORD>';
```

### Step 2.2: Create BucksLink Database
```sql
CREATE DATABASE buckslink OWNER buckslink_dev;
GRANT ALL PRIVILEGES ON DATABASE buckslink TO buckslink_dev;
```

### Step 2.3: Connect to the New Database
In `psql`, switch connection to the `buckslink` database:
```sql
\c buckslink
```
*(The prompt will change from `postgres=#` to `buckslink=#`)*

### Step 2.4: Grant Schema Permissions (PostgreSQL 15+)
```sql
GRANT ALL ON SCHEMA public TO buckslink_dev;
```

### Step 2.5: Apply All Eight Migrations, in Order
*(Updated 2026-12-17. This guide previously covered only 001.)* Run these in `psql` while connected to `buckslink`:
```sql
\i D:/Trading/PipSync/database/migrations/001_initial_observatory.sql
\i D:/Trading/PipSync/database/migrations/002_signal_context_and_revisions.sql
\i D:/Trading/PipSync/database/migrations/003_workspaces_and_rbac.sql
\i D:/Trading/PipSync/database/migrations/004_telegram_connections_and_channels.sql
\i D:/Trading/PipSync/database/migrations/005_telegram_connection_attempt_count.sql
\i D:/Trading/PipSync/database/migrations/006_telegram_ingest_state.sql
\i D:/Trading/PipSync/database/migrations/007_retention_and_source_deleted.sql
\i D:/Trading/PipSync/database/migrations/008_source_workspace_and_revision_unique.sql
```
* **001 only runs once**, on an empty database.
* **003 seeds three development users** with a **public** password. Re-running it resets them. Change the admin password before connecting a real Telegram account (see [runbooks.md](runbooks.md)).

### Step 2.6: Verify Tables
In `psql`, run `\dt`. You should see **13 tables**:
- `message_revisions`
- `signal_revisions`
- `signals`
- `telegram_connections`
- `telegram_discovered_channels`
- `telegram_ingest_gaps`
- `telegram_ingest_state`
- `telegram_messages`
- `telegram_sources`
- `user_sessions`
- `users`
- `workspace_members`
- `workspaces`

Confirm migration 005 with `\d telegram_connections`: it must list `attempt_count`.

---

## 3. Local Environment Configuration (`.env`)

### Step 3.1: Create Local `.env` File
In PowerShell (in `d:\Trading\PipSync`), copy the example file:
```powershell
Copy-Item .env.example .env
```

### Step 3.2: Configure `.env`
Open `.env` in your editor and configure the variables using your password:
```dotenv
# Switch from 'fixture' to 'postgres'
PIPSYNC_MODE=postgres

# Local PostgreSQL connection URL
DATABASE_URL=postgresql://buckslink_dev:<YOUR_PASSWORD>@127.0.0.1:5432/buckslink

API_HOST=127.0.0.1
API_PORT=3001

# Required in postgres mode: a private random secret of 32+ characters (see runbooks.md)
AUTH_SECRET=<generated-locally>
```

Telegram variables (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_ENCRYPTION_KEY`) are described in [runbooks.md](runbooks.md).

> **Security Rule:** Never commit `.env` to Git. `.gitignore` already contains `.env` and `.env.*`, keeping your local credentials safe.

---

## 4. How to Verify Connection & Run Integration Tests

Once the database and `.env` are configured:

### Step 4.1: Verify Integration Suite (PowerShell)
Set the temporary test environment variable and run the integration test:
```powershell
$env:PIPSYNC_TEST_DATABASE_URL = 'postgresql://buckslink_dev:<YOUR_PASSWORD>@127.0.0.1:5432/buckslink'
npm run test:integration
```
*(The suite creates a temporary `pipsync_it_<uuid>` schema, applies all five migrations there, runs 16 tests, and drops the schema. `public` is never modified.)*

### Step 4.2: Start the API in PostgreSQL Mode
```powershell
npm run dev:api
```
Check `http://127.0.0.1:3001/health`. It should report:
```json
{
  "status": "ok",
  "mode": "postgres",
  "telegram": "not-connected",
  "storage": "ready"
}
```
Start the dashboard with `npm run dev --workspace @pipsync/dashboard`, open `http://localhost:3000` and sign in. The badge shows `POSTGRESQL MODE`.

Note: `/health` always reports `telegram: "not-connected"`. That field is static and does not reflect the Telegram connection; use the **Telegram Discovery** tab instead.
