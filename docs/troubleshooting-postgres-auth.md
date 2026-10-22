# Troubleshooting: Password Authentication Failed for `buckslink_dev`

**Error:**
```text
error: password authentication failed for user "buckslink_dev"
code: '28P01'
routine: 'auth_failed'
```

---

## Why This Happened

In your connection command:
```powershell
$env:PIPSYNC_TEST_DATABASE_URL = 'postgresql://buckslink_dev:<YOUR_PASSWORD>@127.0.0.1:5432/buckslink'
```
The text `<YOUR_PASSWORD>` was included literally (with the `<` and `>` characters).

`<YOUR_PASSWORD>` is a **placeholder**. PostgreSQL was expecting the actual password that was assigned to `buckslink_dev` when the user was created in `psql`.

---

## How to Fix (2 Simple Steps)

### Step 1: Set a known password in your open `psql` shell
In your open `psql` window (where you see `postgres=#` or `buckslink=#`), run this command to set a simple password (for example, `devpass123`):

```sql
ALTER USER buckslink_dev WITH PASSWORD 'devpass123';
```
*(You can use `devpass123` or any local password you like, but remember what you choose).*

---

### Step 2: Use that exact password in PowerShell and `.env`

#### A. In your PowerShell terminal:
Set the test environment variable using the exact password you chose (with **no** `<` or `>` brackets):

```powershell
$env:PIPSYNC_TEST_DATABASE_URL = 'postgresql://buckslink_dev:devpass123@127.0.0.1:5432/buckslink'
npm run test:integration
```

#### B. In your `.env` file:
Update line 5 of `.env` to match:
```dotenv
DATABASE_URL=postgresql://buckslink_dev:devpass123@127.0.0.1:5432/buckslink
```

---

## Expected Result

When you run `npm run test:integration` with the matching password, you should see:
```text
✔ enforces source allowlisting and persists a message
✔ deduplicates new and repeated edit events without adding revisions
✔ serializes concurrent edits and lists newest message only once
✔ rolls back a failed write transaction
✔ persists across repository instances (restart recovery)
ℹ tests 5
ℹ pass 5
```
All integration tests will pass against your local PostgreSQL database!
