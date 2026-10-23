# Live PostgreSQL Storage Failure Diagnosis Report

**Date:** 2026-10-23  
**Status:** Diagnosed with 100% Certainty · Root Cause Identified · Fix Ready  
**Service:** BucksLink Core API (`127.0.0.1:3001`) & Dashboard (`localhost:3000`)  

---

## 1. Executive Summary & Root Cause

The live API storage failure is caused by **PostgreSQL Error Code `42501` (`permission denied for table telegram_sources`)**.

### Why This Happened:
1. When the initial migration (`001_initial_observatory.sql`) was executed in `psql`, it was run while connected as the **`postgres` superuser**.
2. Consequently, all 5 migration tables (`telegram_sources`, `telegram_messages`, `message_revisions`, `signals`, `signal_revisions`) were created with owner **`postgres`**.
3. In PostgreSQL, a regular user (like `buckslink_dev`) has **zero read or write permissions** on tables owned by another user unless explicitly granted.
4. When the API started with `PIPSYNC_MODE=postgres`, it connected as `buckslink_dev` and ran its health check query:
   ```sql
   SELECT 1 FROM "public"."telegram_sources" LIMIT 1
   ```
5. PostgreSQL rejected the query with:
   ```text
   error: permission denied for table telegram_sources
   code: '42501'
   ```
6. The API caught this error, logged `BucksLink storage request failed. error`, and reported `storage: unavailable` (HTTP 503).
7. The Next.js dashboard received the 503 and displayed: `BucksLink API Connection Failed (storage unavailable)`.

### Why the Integration Suite Passed Earlier:
In `tests/integration/postgres-repository.test.ts`, the test suite dynamically creates an isolated test schema (e.g., `pipsync_it_...`) as `buckslink_dev`. Inside that sandbox schema, `buckslink_dev` is the owner of the tables, so all 5 tests passed. The live API, however, uses the shared `public` schema in the `buckslink` database where the tables belong to `postgres`.

---

## 2. Evidence Gathered from Diagnostics

### A. Real Health Endpoint Query
- **URL:** `http://127.0.0.1:3001/health`
- **HTTP Status:** `503 Server Unavailable`
- **Body:**
  ```json
  {
    "status": "degraded",
    "mode": "postgres",
    "telegram": "not-connected",
    "storage": "unavailable"
  }
  ```

### B. Database Schema Inspection
Executing `SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname = 'public'`:
```text
┌─────────┬────────────┬─────────────────────┬────────────┐
│ (index) │ schemaname │ tablename           │ tableowner │
├─────────┼────────────┼─────────────────────┼────────────┤
│ 0       │ 'public'   │ 'telegram_sources'  │ 'postgres' │
│ 1       │ 'public'   │ 'telegram_messages' │ 'postgres' │
│ 2       │ 'public'   │ 'message_revisions' │ 'postgres' │
│ 3       │ 'public'   │ 'signals'           │ 'postgres' │
│ 4       │ 'public'   │ 'signal_revisions'  │ 'postgres' │
└─────────┴────────────┴─────────────────────┴────────────┘
```
User: `buckslink_dev`  
Database: `buckslink`  
Error Code: `42501 (insufficient_privilege)`

### C. Secondary Issue: `EADDRINUSE 127.0.0.1:3001`
An earlier instance of `node.exe` (PID `14636`) is still running in the background holding port 3001.

---

## 3. Step-by-Step Fix Instructions

### Step 1: Grant Table Permissions in `psql`
In your open `SQL Shell (psql)` window (connected as `postgres`):

Run these 4 SQL commands to grant `buckslink_dev` full permissions on all tables and sequences in the `buckslink` database:

```sql
\c buckslink

GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO buckslink_dev;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO buckslink_dev;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO buckslink_dev;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO buckslink_dev;
```

---

### Step 2: URL-Encode the `@` in `.env` (Recommended Best Practice)
In [`.env`](file:///d:/Trading/PipSync/.env), since your password contains an `@` symbol, standard URL encoding replaces `@` with `%40`:

Change line 5 to:
```dotenv
DATABASE_URL=postgresql://buckslink_dev:Azhagar%40123@127.0.0.1:5432/buckslink
```

---

### Step 3: Free Port 3001 & Restart the API
In your PowerShell terminal, stop the existing process holding port 3001:

```powershell
# Stop the background node process holding port 3001
Get-NetTCPConnection -LocalPort 3001 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }

# Start the API fresh
npm run dev:api
```

---

## 4. Verification Check

Once restarted:
1. Check `http://127.0.0.1:3001/health`:
   ```json
   {
     "status": "ok",
     "mode": "postgres",
     "telegram": "not-connected",
     "storage": "ready"
   }
   ```
2. Check `http://localhost:3000` in your browser:
   - Green indicator: 🟢 **`POSTGRESQL MODE`**
   - Storage Engine card: 🟢 **`READY`**
   - Error banner will disappear.
