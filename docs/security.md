# Security

## Boundaries

- The listener is a local, authorized Telegram client only; source selection is an explicit allowlist and defaults disabled.
- A Telegram session is a credential. It must live outside the repository/static directories, be readable only by its service account, never be logged, and be revoked through Telegram's active-session controls after suspected exposure.
- `api_id`, `api_hash`, database URLs and dashboard secrets belong in an environment-specific secret store or local `.env`, never source control. `.env`, sessions, dumps, logs and private keys are ignored.
- The development API binds to `127.0.0.1`. Remote deployment requires authenticated users, role-based authorization for source controls, CSRF protection for cookie sessions, TLS, request limits and a reverse proxy.

## Data handling

Messages are sensitive third-party content. Retain the minimum content/metadata required, encrypt disks/backups, redact error logs, restrict database access, and define a retention/deletion process before real ingestion. Raw update metadata must exclude credentials and session material. Treat every message as untrusted input; parse it, never execute it.

## Recovery

On a suspected session compromise: stop listener, revoke the session in Telegram, rotate API/database/dashboard secrets as appropriate, inspect access logs, and create a fresh session with restrictive filesystem ACLs. Restore only encrypted, access-controlled database backups. No recovery path can trigger a trade because no execution capability exists.
