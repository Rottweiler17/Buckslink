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

### Step 2.5: Apply the Initial Migration
You can apply the migration file directly from `psql` using the forward-slash path:
```sql
\i D:/Trading/PipSync/database/migrations/001_initial_observatory.sql
```
*(If `\i` has any path escaping issue, you can simply open `001_initial_observatory.sql`, copy all lines, and paste them directly into the psql window).*

### Step 2.6: Verify Tables
In `psql`, run:
```sql
\dt
```
You should see:
- `message_revisions`
- `signal_revisions`
- `signals`
- `telegram_messages`
- `telegram_sources`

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
```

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
*(The test suite automatically creates a temporary test schema, runs the migration, verifies allowlisting, message insertion, deduplication, edits, rollback, listing, concurrency, and restart recovery, then drops the temporary schema).*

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
And the Next.js dashboard at `http://localhost:3000` will dynamically update its badge to `POSTGRESQL MODE`!
