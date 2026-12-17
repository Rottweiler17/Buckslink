# Runbooks

## Local fixture demonstration

Run the commands in the README with `PIPSYNC_MODE=fixture` (the default). The API loads sanitized messages from `tests/fixtures/telegram-events.json` into the same in-memory repository it serves, so check `http://127.0.0.1:3001/api/messages?limit=50`. Fixture replay never authenticates with Telegram and does not survive an API restart by design.

## Database migration

After provisioning PostgreSQL, set `PIPSYNC_MODE=postgres` and `DATABASE_URL` in `.env`. The API loads `.env` locally. Apply the SQL with a PostgreSQL client, for example:

```powershell
psql $env:DATABASE_URL -f database/migrations/001_initial_observatory.sql
```

Start the API only after the migration succeeds. `GET /health` reports `storage: ready` only when its configured PostgreSQL repository can run a health query. Database failures yield a generic API error and must be investigated through protected service logs, never by exposing connection strings to clients.

## PostgreSQL integration test procedure

Create a separate disposable database and minimally privileged role that can create/drop schemas in that database. Do not point this command at production. Set `PIPSYNC_TEST_DATABASE_URL` only for the test shell, then run `npm run test:integration`. The suite creates a random schema, runs `001_initial_observatory.sql`, tests allowlisting, deduplication, edits, transaction rollback, listing, concurrent revisions and restart recovery, and drops the schema in teardown.

The test did not run against PostgreSQL in this workspace because no PostgreSQL service or test URL is available.

## Telegram session procedure (not yet implemented)

Complete the compliance gate, use the account owner's own `api_id` and `api_hash`, execute interactive local authorization on the machine hosting the listener, then restrict the session file to that service account. Do not use session strings, verification codes, passwords or API hashes in source code, terminals captured in logs, or support chat. Revoke a session through Telegram's active sessions on exposure.

## Dashboard sign-in (added 2026-12-17)

The dashboard requires a workspace sign-in. The API enforces authentication by default.

- **Fixture mode:** sign in with a seeded synthetic account from `services/telegram-listener/src/fixture-repository.ts` (for example the `admin@buckslink.local` ADMIN account).
- **Postgres mode:** the API refuses to start until `.env` contains a private `AUTH_SECRET` of 32+ characters. Generate it locally without displaying it:

  ```powershell
  node -e "require('fs').appendFileSync('.env', '\nAUTH_SECRET=' + require('crypto').randomBytes(48).toString('hex') + '\n')"
  ```

  Sign in with a user seeded by migration 003. The seeded development password is public, so change it via `POST /api/auth/change-password` before connecting a real Telegram account. Re-applying migration 003 resets the seeded passwords.
- Changing `AUTH_SECRET` invalidates all existing sessions.
- Sign out with the header button. It revokes the session server-side and clears the `buckslink_session` cookie.
