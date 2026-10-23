# Milestone 5A Implementation Plan (Final) — Telegram Account Connection & Channel Discovery (Read-Only)

**Date:** 2026-10-23T15:55:00+05:30  
**Project:** BucksLink (formerly PipSync)  
**Milestone:** Milestone 5A — Telegram Account Authorization, Channel & Group Discovery, Search, and Allowlist Persistence (Read-Only)  
**Status:** REVISED & FINALIZED / PENDING EXPLICIT USER APPROVAL

---

## 1. Executive Summary & Strict Scope Boundaries

### 1.1 Objective
Build an authenticated, read-only Telegram account connection and channel discovery experience scoped strictly to workspace tenancy:
1. **Interactive Multi-Step Authorization:** Authorize a user-owned personal Telegram account via official MTProto protocols using a stateful, rate-limited, and time-bounded handshake (Phone Number $\rightarrow$ Verification Code $\rightarrow$ Optional 2FA Cloud Password).
2. **Channel & Group Discovery:** Retrieve accessible dialogs (broadcast channels, supergroups, and basic groups) where the authenticated account possesses legitimate membership.
3. **Explicit Metadata Representation:** Parse dialog metadata (chat ID, title, @username, participant count, admin/member permissions, channel type) without fabricating missing values; explicitly represent unavailable fields as `null`.
4. **Interactive Channel Directory & Search UI:** Render a responsive, searchable directory with filter pills (`All`, `Channels`, `Supergroups`, `Groups`), real-time search, and clear empty/loading/error states.
5. **Workspace-Safe Transactional Allowlist Persistence:** Persist channel selection changes into PostgreSQL within a database transaction scoped strictly to `(workspace_id, telegram_chat_id)`.

### 1.2 Strict Scope Boundaries
* **NO Message Collection:** Zero message history fetching, zero event listening, and zero update polling loops.
* **NO AI Processing:** Zero prompt construction, embeddings, or LLM processing of Telegram platform data (enforcing [Telegram API Terms clause 1.3](https://core.telegram.org/api/terms)).
* **NO Broker / MT5 Integration:** Zero broker credentials, SDK calls, order routing, or live broker connections.
* **NO Platform Bypasses:** No scraping, invite-wall circumvention, or querying of channels where the account lacks membership.

---

## 2. Compliance Review & Primary Source Verification

### 2.1 Primary Telegram API Terms & Platform Constraints
| Compliance Dimension | Official Telegram Citation & Primary Source URL | Confirmed Legal & Technical Restriction | BucksLink Milestone 5A Technical Implementation |
| :--- | :--- | :--- | :--- |
| **AI / Machine Learning Prohibition** | [Telegram API Terms of Service, Clause 1.3](https://core.telegram.org/api/terms) | **Confirmed Absolute Ban:** Licensees may not use data obtained from Telegram to *"train, fine-tune, or otherwise develop, enhance, or deploy artificial intelligence, machine learning, or similar technologies."* | **Strictly Enforced:** No AI model inference, embeddings, or LLM prompts are used. Channel metadata (title, username, ID, type) is strictly processed deterministically. |
| **Token & Session Confidentiality** | [Telegram API Terms of Service, Clause 1.4](https://core.telegram.org/api/terms) | **Confirmed Security Mandate:** Developers are responsible for keeping API credentials, session keys, and access hashes confidential and secure. | **Strictly Enforced:** MTProto session strings and pre-auth state are encrypted at rest with AES-256-GCM using a dedicated secret. Plaintext sessions are never stored, logged, or serialized in API responses. |
| **Spam, Scraping, & Account Abuse** | [Telegram API Terms of Service, Clause 2](https://core.telegram.org/api/terms) & [Telegram Developer FAQ](https://core.telegram.org/api/faq) | **Confirmed Abuse Restriction:** Automated bulk scraping, unsolicited interactions, and unauthorized access attempts result in immediate API key and account termination. | **Strictly Enforced:** Discovery is read-only, initiated on user request, and limited strictly to dialogues the user's authenticated account already belongs to. |
| **Flood Wait Limits** | [Telegram API Error Documentation (Error 420: FLOOD_WAIT_X)](https://core.telegram.org/api/errors#420-flood) | **Confirmed Rate Limit:** Sending too many requests triggers a mandatory cooldown period of $X$ seconds. Ignoring flood limits results in prolonged phone number or IP bans. | **Strictly Enforced:** The adapter catches `FloodWaitError`, extracts the cooldown seconds, returns HTTP 429 with `Retry-After`, and disables UI retry triggers until the timer expires. |
| **Channel Access Boundaries** | [Telegram Channels & Supergroups Overview](https://core.telegram.org/api/channel) | **Confirmed Permission Boundary:** Private channel contents and participant lists cannot be read without valid membership or admin rights. | **Strictly Enforced:** If metadata (e.g. participant count) is restricted or hidden, it is stored as `null`, never guessed. |

---

## 3. Dedicated Session Encryption & Cryptographic Architecture

### 3.1 Encryption Key Separation & Fail-Closed Behavior
* **Dedicated Environment Secret:** Session encryption uses a dedicated 256-bit (32-byte) secret: `TELEGRAM_SESSION_ENCRYPTION_KEY`.
* **Strict Separation:** This key is completely decoupled from `AUTH_SECRET` (used for JWT session tokens) and `DATABASE_URL` (database credentials).
* **Fail-Closed Validation:** At application startup, `config.ts` validates that `TELEGRAM_SESSION_ENCRYPTION_KEY` is present and represents exactly 32 bytes (64 hex characters). If missing or malformed, the API process refuses to start in production, or disables Telegram operations fail-closed with HTTP 503 `ENCRYPTION_KEY_UNAVAILABLE`.

### 3.2 Authenticated Encryption (AES-256-GCM)
* **Algorithm:** AES-256-GCM (Galois/Counter Mode) via Node.js native `crypto.createCipheriv` / `crypto.createDecipheriv`.
* **Unique Nonce (IV):** A fresh, cryptographically secure 12-byte initialization vector (`crypto.randomBytes(12)`) is generated for **every** encryption call. Nonces are never reused.
* **Authentication Tag:** A 16-byte GCM authentication tag (`cipher.getAuthTag()`) is computed across the ciphertext.
* **Additional Authenticated Data (AAD):** The workspace ID (`workspace_id`) is bound into the cipher as AAD (`cipher.setAAD(Buffer.from(workspaceId, 'utf8'))`). This guarantees that a ciphertext encrypted for Workspace A can never be decrypted or repurposed inside Workspace B, even if the primary encryption key were identical.

### 3.3 Serialized Storage Format & Versioning
Stored session strings in `telegram_connections.session_encrypted` use the structured versioned format:
$$\text{format} = \texttt{v1:<iv\_hex>:<auth\_tag\_hex>:<ciphertext\_hex>}$$

* Any bit flip, truncation, or tampering with the IV, tag, or ciphertext causes `decipher.final()` to fail with an unhandled authentication error, aborting decryption fail-closed.

### 3.4 Key Rotation & Disaster Recovery Strategy
1. **Key Rotation Workflow:**
   - A secondary environment variable `TELEGRAM_SESSION_ENCRYPTION_KEY_FALLBACK` can be provided during rotation windows.
   - When decrypting, if `v1` fails with the primary key, the adapter attempts decryption with the fallback key.
   - Upon successful decryption, the session is immediately re-encrypted with the primary key and updated in the database.
2. **Key Loss Recovery:**
   - If the encryption key is permanently lost or destroyed, stored session strings are mathematically unrecoverable by design.
   - System response: Connection records transition to `REVOKED` / `DISCONNECTED`, and the operator is required to re-authenticate their Telegram account.

---

## 4. GramJS API Verification & Typed Adapter Abstraction

### 4.1 Verification Findings
* **Installed / Stable Version:** `telegram@2.26.22` (verified on npm registry).
* **Stateless HTTP Architecture:** Because HTTP endpoints are discrete requests, the MTProto client state between Step 1 (`sendCode`) and Step 2 (`signIn`) must be reconstructed:
  1. In Step 1, `client.connect()` initializes a DC connection and generates an initial authorization key. Calling `client.session.save()` exports a pre-auth session string.
  2. GramJS returns `phoneCodeHash`.
  3. The backend encrypts this pre-auth session string using `TELEGRAM_SESSION_ENCRYPTION_KEY` and saves it into `flow_state_encrypted` alongside `phone_code_hash`.
  4. In Step 2, when the user provides the verification code, the backend decrypts `flow_state_encrypted`, initializes `new TelegramClient(new StringSession(decryptedPreAuthSession), apiId, apiHash)`, connects, and executes `client.signInUser({ apiId, apiHash }, { phoneNumber, phoneCodeHash, phoneCode })`.
  5. Upon success, `client.session.save()` outputs the authenticated session, which is AES-256-GCM encrypted and stored in `session_encrypted`, while `flow_state_encrypted` and `phone_code_hash` are completely wiped.
* **No Unverified Parity Claims:** GramJS is treated as an independent JavaScript MTProto implementation, wrapped behind `ITelegramClientAdapter`.

### 4.2 Typed Adapter Interface (`ITelegramClientAdapter`)
```typescript
export interface TelegramSendCodeResult {
  phoneCodeHash: string;
  preAuthSessionEncrypted: string;
  isCodeViaApp: boolean;
  timeoutSeconds?: number;
}

export interface TelegramSignInResult {
  status: 'CONNECTED' | 'PENDING_PASSWORD';
  telegramUserId?: string;
  telegramUsername?: string;
  sessionEncrypted?: string;
}

export interface DiscoveredDialogMetadata {
  telegramChatId: string;
  title: string;
  username: string | null;
  type: 'CHANNEL' | 'SUPERGROUP' | 'GROUP';
  participantCount: number | null;
  isCreator: boolean;
  isAdmin: boolean;
  canReadMessages: boolean | null;
}

export interface ITelegramClientAdapter {
  sendCode(phoneNumber: string, workspaceId: string): Promise<TelegramSendCodeResult>;
  signIn(
    phoneNumber: string,
    phoneCodeHash: string,
    phoneCode: string,
    preAuthSessionEncrypted: string,
    workspaceId: string,
  ): Promise<TelegramSignInResult>;
  signIn2FA(
    password: string,
    preAuthSessionEncrypted: string,
    workspaceId: string,
  ): Promise<TelegramSignInResult>;
  getDialogs(sessionEncrypted: string, workspaceId: string): Promise<DiscoveredDialogMetadata[]>;
  disconnect(sessionEncrypted?: string, workspaceId?: string): Promise<void>;
}
```

---

## 5. Authentication Flow Safety & Consistent State Machine

### 5.1 Pending Connection Schema Consistency
* In `telegram_connections`, `session_encrypted` is `NULL` while an authentication flow is pending (`PENDING_CODE` or `PENDING_PASSWORD`).
* A database `CHECK` constraint guarantees that a connection can **never** be marked `CONNECTED` without a non-null `session_encrypted`:
  ```sql
  CONSTRAINT chk_connected_requires_session CHECK (status != 'CONNECTED' OR session_encrypted IS NOT NULL)
  ```
* A database `CHECK` constraint guarantees that pending statuses must have a valid flow hash and expiration:
  ```sql
  CONSTRAINT chk_pending_requires_flow CHECK (status NOT IN ('PENDING_CODE', 'PENDING_PASSWORD') OR (phone_code_hash IS NOT NULL AND flow_expires_at IS NOT NULL))
  ```

### 5.2 Flow Safety & Security Invariants
1. **User and Workspace Binding:** Every auth flow is pinned to `(workspace_id, user_id)`. User A cannot submit a code for User B's pending login.
2. **Time-To-Live Expiration (10 Minutes):** Transient auth records in `telegram_connections` (`phone_code_hash`, masked phone, attempt counter) expire automatically 600 seconds after creation. Subsequent verification attempts on expired flows fail with HTTP 400 `EXPIRED_VERIFICATION_FLOW`.
3. **Attempt Limiting (Max 5 Attempts):**
   - Each incorrect verification code or 2FA password increments `attempt_count`.
   - On the 5th failed attempt, the flow is immediately invalidated (`status = 'ERROR'`), and `phone_code_hash` is cleared to prevent brute-force exploitation.
4. **Rate Limiting:** Maximum 3 code requests per 60 minutes per user/IP to prevent Telegram API phone-ban triggers.
5. **Zero Persistence of Codes / Passwords:** Verification codes and 2FA passwords exist only in stack variables during request handling. They are **never logged, saved to database columns, or retained in persistent memory**.
6. **Automatic Cleanup:** Initiating a new `send-code` request automatically cleans up any existing uncompleted or expired pending flow for that workspace user.

---

## 6. Metadata Correctness & Non-Fabrication Rules

Telegram channels exhibit diverse privacy settings, member-list restrictions, and access levels:
1. **Participant Counts:**
   - Public supergroups and channels generally expose `participants_count`.
   - Private broadcast channels where the user is an ordinary member frequently omit participant counts.
   - **Rule:** If `participants_count` is absent or inaccessible, store `participantCount: null`. **Never fabricate or estimate member counts.**
2. **Read Permissions:**
   - Users may belong to a channel with restricted reading rights, or basic groups where history is hidden.
   - **Rule:** If permission status is not explicitly verified via chat admin rights or participant privileges, set `canReadMessages: null`.
3. **Identity Verification:**
   - Every discovered dialogue's ID and access hash are verified directly against the active MTProto session entities to ensure results originate solely from the authenticated user's actual account dialogs.

---

## 7. Migration Safety & PostgreSQL Schema: Migration 004

### 7.1 Existing Migration Runner Context
The integration runner and live repository execute migrations sequentially:
`001_initial_observatory.sql` $\rightarrow$ `002_signal_context_and_revisions.sql` $\rightarrow$ `003_workspaces_and_rbac.sql` $\rightarrow$ `004_telegram_connections_and_channels.sql`.

### 7.2 Safe Schema Definition (`database/migrations/004_telegram_connections_and_channels.sql`)
```sql
-- Migration 004: Telegram Account Connections & Discovered Channels
-- Non-destructive; preserves all existing workspaces, messages, signals, and sources

-- 1. Workspace-Safe Telegram Sources Allowlist Uniqueness
-- Drop the old global chat ID uniqueness constraint from 001 if present
ALTER TABLE telegram_sources DROP CONSTRAINT IF EXISTS telegram_sources_telegram_chat_id_key;

-- Introduce composite workspace-scoped uniqueness constraint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_workspace_telegram_source'
  ) THEN
    ALTER TABLE telegram_sources 
      ADD CONSTRAINT uq_workspace_telegram_source UNIQUE (workspace_id, telegram_chat_id);
  END IF;
END$$;

-- 2. Telegram Connections Table
CREATE TABLE IF NOT EXISTS telegram_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    phone_masked TEXT NOT NULL,
    session_encrypted TEXT,
    telegram_user_id TEXT,
    telegram_username TEXT,
    status TEXT NOT NULL CHECK (status IN ('PENDING_CODE', 'PENDING_PASSWORD', 'CONNECTED', 'DISCONNECTED', 'REVOKED', 'ERROR')),
    phone_code_hash TEXT,
    flow_state_encrypted TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    flow_expires_at TIMESTAMPTZ,
    last_connected_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_workspace_user_telegram_connection UNIQUE(workspace_id, user_id),
    CONSTRAINT chk_connected_requires_session CHECK (status != 'CONNECTED' OR session_encrypted IS NOT NULL),
    CONSTRAINT chk_pending_requires_flow CHECK (status NOT IN ('PENDING_CODE', 'PENDING_PASSWORD') OR (phone_code_hash IS NOT NULL AND flow_expires_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_telegram_connections_workspace_user 
    ON telegram_connections(workspace_id, user_id);

-- 3. Discovered Channels Directory Table
CREATE TABLE IF NOT EXISTS telegram_discovered_channels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
    telegram_chat_id BIGINT NOT NULL,
    title TEXT NOT NULL,
    username TEXT,
    type TEXT NOT NULL CHECK (type IN ('CHANNEL', 'SUPERGROUP', 'GROUP')),
    participant_count INTEGER,
    is_creator BOOLEAN NOT NULL DEFAULT FALSE,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    can_read_messages BOOLEAN,
    discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_workspace_discovered_chat UNIQUE(workspace_id, telegram_chat_id)
);

CREATE INDEX IF NOT EXISTS idx_discovered_channels_workspace_type 
    ON telegram_discovered_channels(workspace_id, type);
CREATE INDEX IF NOT EXISTS idx_discovered_channels_workspace_title 
    ON telegram_discovered_channels(workspace_id, title);
```

---

## 8. Workspace-Safe Allowlist Synchronization & Collision Protection

### 8.1 The Cross-Workspace Collision Fix
Previously, `telegram_sources` had `telegram_chat_id BIGINT NOT NULL UNIQUE`. If Workspace A and Workspace B both wished to monitor the same Telegram channel:
1. Under the old constraint, an upsert by Workspace B would either crash on unique constraint violation OR overwrite Workspace A's row.
2. Under Migration 004, the constraint is replaced with `UNIQUE (workspace_id, telegram_chat_id)`.
3. The upsert query is strictly scoped to the workspace:
   ```sql
   INSERT INTO telegram_sources (id, workspace_id, telegram_chat_id, display_title, enabled, updated_at)
   VALUES ($1, $2, $3, $4, $5, NOW())
   ON CONFLICT (workspace_id, telegram_chat_id) DO UPDATE 
   SET display_title = EXCLUDED.display_title,
       enabled = EXCLUDED.enabled,
       updated_at = NOW();
   ```
4. **Collision Invariant:** Workspace B can never modify, overwrite, or access Workspace A's source row, even if both workspaces monitor the exact same Telegram chat ID.

---

## 9. Comprehensive Testing & Acceptance Criteria

### 9.1 Unit & Integration Test Suite (`tests/telegram-discovery.test.ts`)
1. **Pending Session State Tests:**
   - Proves a pending connection can be created with `session_encrypted = NULL` and status `PENDING_CODE`.
   - Proves attempting to mark a row `CONNECTED` when `session_encrypted = NULL` violates database constraint `chk_connected_requires_session` and fails closed.
2. **Cross-Workspace Allowlist Collision Tests:**
   - Workspace 1 allowlists Telegram chat ID `-100123456789` as `enabled: true`.
   - Workspace 2 allowlists the exact same chat ID `-100123456789` as `enabled: false`.
   - Asserts that both rows exist simultaneously in PostgreSQL without constraint violation.
   - Asserts that Workspace 2's write does not change Workspace 1's `workspace_id`, `display_title`, or `enabled` status.
3. **AES-256-GCM Session Encryption Tests:**
   - Encryption/decryption round-trip with correct key and workspace AAD.
   - Tamper test: Single-bit modification of ciphertext or authentication tag throws decryption failure.
   - Cross-tenant test: Attempting decryption using a different `workspaceId` fails closed.
   - Missing key test: Service throws immediate error if `TELEGRAM_SESSION_ENCRYPTION_KEY` is undefined or incorrect length.
4. **Mock MTProto Client Handshake Tests:**
   - `sendCode` generates valid phone hash and sets `PENDING_CODE` status.
   - `signIn` with correct code transitions to `CONNECTED` and returns masked phone.
   - `signIn` with 2FA required transitions to `PENDING_PASSWORD`.
   - `signIn2FA` with valid password completes connection.
   - Expired flow test: Verification after 10 minutes returns 400 `EXPIRED_VERIFICATION_FLOW`.
   - Attempt limit test: 5 wrong verification codes invalidate flow and clear state.
   - Rate limit test: 4th code request within an hour returns 429.
   - Flood wait test: Mock `FloodWaitError(seconds=120)` returns HTTP 429 with `Retry-After: 120`.
5. **Metadata Correctness Tests:**
   - Correctly preserves `participantCount: null` and `canReadMessages: null` when unavailable.
   - Search filtering: Substring match on title, username, and ID.
   - Type filtering: Filter by `CHANNEL`, `SUPERGROUP`, `GROUP`.
6. **Zero Real Telegram Credentials:** Automated test runs use 100% synthetic mock fixtures.

---

## 10. Required Environment Variables

Add to `.env` (and `.env.example`):
```bash
# Telegram API Credentials (Obtained from https://my.telegram.org)
TELEGRAM_API_ID=12345678
TELEGRAM_API_HASH=0123456789abcdef0123456789abcdef

# Dedicated 256-bit AES-GCM Session Encryption Key (64 hex characters)
# Generate via: node -e "console.log(crypto.randomBytes(32).toString('hex'))"
TELEGRAM_SESSION_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

---

## 11. Windows Beginner Setup Instructions

For developers running on Windows 10/11:
1. **Generate Session Encryption Key:**
   Open PowerShell and execute:
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   Copy the 64-character output and paste it into `.env` as `TELEGRAM_SESSION_ENCRYPTION_KEY=...`.
2. **Obtain Telegram API Credentials:**
   - Visit [my.telegram.org](https://my.telegram.org) and log in with your phone number.
   - Navigate to **API development tools**.
   - Create a basic application (e.g. App title: `BucksLink`, Short name: `buckslink`).
   - Copy `App api_id` and `App api_hash` into your `.env` file.
3. **Install Dependencies:**
   In project root:
   ```powershell
   npm install telegram@2.26.22
   ```
4. **Run Verification:**
   ```powershell
   npm test
   npm run typecheck
   npm run lint
   ```

---

## 12. Files to Create or Modify

| File Path | Action | Description |
| :--- | :---: | :--- |
| `database/migrations/004_telegram_connections_and_channels.sql` | **NEW** | Migration defining `telegram_connections`, `telegram_discovered_channels`, and composite uniqueness on `telegram_sources (workspace_id, telegram_chat_id)`. |
| `packages/contracts/src/telegram-discovery.ts` | **NEW** | TypeScript contracts for connection states, channel metadata, and sync results. |
| `packages/contracts/src/index.ts` | **MODIFIED** | Export telegram discovery contracts. |
| `services/api/src/config.ts` | **MODIFIED** | Add `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_SESSION_ENCRYPTION_KEY` validation. |
| `services/telegram-listener/src/crypto-session.ts` | **NEW** | Dedicated AES-256-GCM session encryption/decryption utilities with AAD workspace binding. |
| `services/telegram-listener/src/telegram-client-adapter.ts` | **NEW** | `ITelegramClientAdapter` interface and GramJS client implementation. |
| `services/telegram-listener/src/repository.ts` | **MODIFIED** | Add connection and discovered channel signatures to `ObservatoryRepository`. |
| `services/telegram-listener/src/fixture-repository.ts` | **MODIFIED** | Add in-memory implementations and synthetic fixtures for tests. |
| `services/telegram-listener/src/postgres-repository.ts` | **MODIFIED** | Add PostgreSQL persistence for connections and discovered channels with workspace-scoped upsert. |
| `services/api/src/server.ts` | **MODIFIED** | Add connection, auth handshake, channel sync, and allowlist toggle REST endpoints. |
| `apps/dashboard/app/page.tsx` | **MODIFIED** | Add interactive Telegram Account connect modal, status badge, channel directory, search, and allowlist toggles. |
| `apps/dashboard/app/styles.css` | **MODIFIED** | Styling for modal, channel directory table, member badges, and toggle switches. |
| `docs/compliance.md` | **MODIFIED** | Record primary source compliance assessment for read-only channel discovery. |
| `tests/telegram-discovery.test.ts` | **NEW** | Unit test suite for encryption, mock handshake, flood waits, metadata correctness, and tenant isolation. |
| `tests/integration/postgres-repository.test.ts` | **MODIFIED** | Integration tests executing Migration 004 and testing database persistence and cross-workspace collisions. |

---

## 13. Acceptance Criteria Checklist

Before Milestone 5A can be considered complete:
- [ ] Dedicated `TELEGRAM_SESSION_ENCRYPTION_KEY` is enforced; plaintext session strings are never stored or logged.
- [ ] AES-256-GCM authenticated encryption verified with tamper-detection unit tests.
- [ ] A pending connection can be created without a session (`session_encrypted IS NULL` during `PENDING_CODE`).
- [ ] A connection cannot be marked `CONNECTED` without a valid encrypted session (enforced by DB check constraint).
- [ ] Cross-workspace collision test proves Workspace 1 and Workspace 2 can configure the same chat ID without overwriting each other.
- [ ] GramJS client adapter handles `sendCode`, `signIn`, 2FA password, and `getDialogs` with typed abstractions.
- [ ] Transient login flows expire after 10 minutes and enforce a 5-attempt ceiling.
- [ ] Missing metadata (participant counts, read permissions) is stored and rendered as `null`, never fabricated.
- [ ] Toggling a channel updates `telegram_sources` transactionally without starting message ingestion or polling loops.
- [ ] `FloodWaitError` returns HTTP 429 with `Retry-After` header and safe UI countdown.
- [ ] Automated tests run 100% against mock Telegram fixtures (zero real Telegram accounts in tests).
- [ ] `npm test`, `npm run test:integration`, `npm run typecheck`, `npm run lint`, and `npm run build` all pass cleanly with exit code 0.
