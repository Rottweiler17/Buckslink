# Milestone 5B — Telegram Terms Review (signed off 2026-12-17)

**Date:** 2026-12-17
**Status:** **SIGNED OFF by the owner on 2026-12-17** (see §8). This is an engineering compliance review, **not legal advice**. Legal advice is still recommended for Q2.

**Proposed 5B scope being reviewed.**
* The owner's **own** Telegram account, connected through BucksLink's own `api_id`.
* **Passively receives** new and edited messages, as they arrive, from channels and groups the account already belongs to **and** the owner has allowlisted.
* Parses them with **deterministic, non-AI** code into trading-signal records in the owner's own PostgreSQL database.
* No sending, no joining, no read-receipt changes, no AI.

## 1. Sources read (fetched 2026-12-17)

| Document | URL |
|---|---|
| Telegram API Terms of Service | <https://core.telegram.org/api/terms> |
| Content Licensing & AI Scraping Terms (linked from API ToS 1.5) | <https://telegram.org/tos/content-licensing> |
| Obtaining api_id | <https://core.telegram.org/api/obtaining_api_id> |

**Caveats.**
* **None of the pages shows a "last updated" date**, so the version reviewed is identified only by its fetch date. Re-check before release, and whenever Telegram sends an in-app terms notice (the API ToS reserves the right to expand the terms).
* **Not read:** the Bot Developer Terms (not applicable; this is not a bot), the Security Guidelines (referenced by 1.1), and the sponsored-messages documentation (relevant to open question Q2).

## 2. Clause-by-clause assessment

| Clause | Requirement (paraphrased) | Proposed 5B | Assessment |
|---|---|---|---|
| **API ToS 1.5 and the Content Licensing "LLMs & AI" section** | No use, access or aggregation of Telegram data to train, fine-tune, or develop, enhance, benchmark or **deploy** AI/ML. Narrow exception only with explicit, ongoing consent from all relevant users. | Deterministic regex/grammar parser; no AI anywhere | ✅ **Compliant, provided this stays true.** The ban covers *deployment*, not just training, so **any** future AI or LLM step on Telegram-derived content (including summarising or "smart parsing") stays prohibited. The existing project invariant must be kept. |
| **Content Licensing (intro and licence)** | Access to user content only for ordinary, legitimate use. Data needed to operate a legitimate third-party client is licensed **only to the extent strictly required** to operate the service, subject to privacy law. | Stores messages only from **allowlisted** chats, to produce signals | ⚠️ **Defensible but must be minimised.** Store only what the signal pipeline needs, with retention limits ([retention policy](milestone-5b-data-retention-policy.md)). No archiving of non-allowlisted chats. No bulk history scraping. See Q1. |
| **API ToS 1.1** | Guard user privacy with utmost care; follow the Security Guidelines | Encrypted sessions, auth enforced, RBAC, masked phone number. The guidelines are protocol-level checks that GramJS performs (§6). | ✅ Compliant for current scope. |
| **API ToS 1.3** | Basic Telegram features must keep working for the user and their contacts | Passive receive only | ✅ Nothing is altered. |
| **API ToS 1.4** | Do not interfere with basic functionality: no acting without the user's knowledge, no breaking self-destruct, no tampering with online/last-seen, read status ("ghost mode") or typing | Worker must **never** call read-history or mark-read, never set online/offline status, never send typing indicators | ✅ **Compliant by design, if enforced.** This becomes a hard rule in ADR-003, backed by a code test that bans those calls. |
| **API ToS 2.1** | Each app uses its own `api_id` | Owner's own `api_id` from `.env` | ✅ |
| **API ToS 2.2** | Users must be told prominently that the app uses the Telegram API | Notice on the sign-in screen and the Telegram tab | ✅ Done (A1). |
| **API ToS 2.3 / 2.4** | No "Telegram" in the app title unless preceded by "Unofficial"; no official Telegram logo | Name is "BucksLink" | ✅ The name complies. **Action A2:** confirm the dashboard uses no Telegram logo. |
| **API ToS 3.1 / 3.2** | Monetisation allowed, but must be described in app store listings | Not monetised; personal use | ✅ Not applicable now. Revisit if offered to others. |
| **API ToS 3.3** | Apps that access channel content must support official sponsored messages | BucksLink is not a chat client; it shows derived signals, not channel feeds | ❓ **Open: Q2.** |
| **API ToS 4.1 / 4.2** | Telegram notifies about violations; API access may end if not fixed within 10 days | — | Operational. The owner must watch for Telegram service messages. |
| **obtaining_api_id** | Clients are monitored. Flooding, spam or fake counters mean a permanent ban. Accounts using unofficial clients are **automatically under observation**. Appeals go to recover@telegram.org. | One long-lived connection; passive updates; bounded catch-up; FLOOD_WAIT honoured | ⚠️ **Inherent account risk.** It cannot be removed, only reduced. Keep the API call volume minimal. The owner accepts the residual risk of using a personal account. |

**Not covered by any document read:**
* handling of remotely deleted messages;
* secret chats;
* retention periods;
* keeping the API hash confidential;
* "userbots" as such;
* financial or trading content.

Because the terms are silent, the conservative defaults below apply.

## 3. Conditions for 5B (if approved, these become acceptance criteria)

| # | Condition |
|---|---|
| C1 | **No AI or ML** on any Telegram-derived data, including "deployment" (inference). The ban is kept in `AGENTS.md` and `compliance.md`. |
| C2 | **Allowlisted chats only.** Updates from other chats are dropped before storage. Nothing is logged except counts. |
| C3 | **No read-receipt, online-status or typing interference** (API ToS 1.4). A code test fails if forbidden API methods are referenced in the worker. |
| C4 | **No historical scraping.** Collection starts when a chat is allowlisted. Gap catch-up after downtime is bounded, see ADR-003. Any backfill needs a separate owner decision. |
| C5 | **Data minimisation and retention** per [the retention policy](milestone-5b-data-retention-policy.md), including honouring remote deletions. |
| C6 | **No sending, joining, leaving, forwarding or reacting.** The worker is read-only. |
| C7 | **Flood safety.** Honour `FLOOD_WAIT`. Bounded reconnect backoff. One connection per account. |
| C8 | **Transparency** (2.2). The dashboard states that BucksLink uses the Telegram API and lists what it collects. |

## 4. Open questions (owner, legal advice recommended)

* **Q1 — "Strictly required" storage.** Is storing message text needed? The signal parser needs it at parse time; the revision audit trail needs it afterwards.
  * **Proposed answer:** store the text for a limited retention window, then purge the text and keep only the structured signal. Decided in the retention policy.
* **Q2 — Sponsored messages (3.3).** Does BucksLink count as an app that "accesses content from Telegram channels" in the sense that obliges it to show sponsored messages? It renders no channel feed.
  * **Proposed position:** it is not a client feed, so 3.3 does not apply.
  * **Risk:** this is a reading of the clause, not settled. If unsure, do not display raw channel text in the dashboard, and show only derived signals.
* **Q3 — Account risk acceptance.** The owner accepts that personal accounts using unofficial clients are monitored and could be restricted, despite compliant use.

## 5. Actions before 5B code

| ID | Action |
|---|---|
| A1 | ~~Add the Telegram-API transparency notice to the dashboard (2.2).~~ ✅ Done 2026-12-17: a notice on the sign-in screen, plus a "How BucksLink uses Telegram" panel on the Telegram tab (what is stored, what is not done, security, disconnect). |
| A2 | ~~Confirm that no Telegram logo or trademark is used in the UI (2.4).~~ ✅ Checked 2026-12-17: no Telegram logo, SVG or telegram.org image assets in `apps/dashboard/app`. |
| A3 | ~~Read the Telegram Security Guidelines (1.1) and record any requirements.~~ ✅ Done 2026-12-17; see §6. |
| A4 | ~~Owner signs off on §3 conditions C1–C8 and answers Q1–Q3.~~ ✅ Done 2026-12-17 (§8). |

**Owner sign-off:** ☑ Approved, 2026-12-17. Decisions are recorded in §8.


## 6. Security Guidelines review (A3, 2026-12-17)

**Source:** <https://core.telegram.org/mtproto/security_guidelines>, "Security Guidelines for Client Developers". The page has no "last updated" date and says all clients must comply.

**What it covers.** Only the MTProto wire protocol and key exchange:
* Diffie-Hellman parameter, `g_a`/`g_b`, SHA1 and nonce validation, and a secure random generator for the DH secrets;
* for encrypted messages, the `msg_key` (SHA256), length/padding, `session_id` and `msg_id` checks (parity, duplicates, time window);
* discarding a failed message and reconnecting.

**Who is responsible.** All of these checks run **inside the MTProto library**, which is GramJS (`telegram` 2.26.22) here. BucksLink's code performs no MTProto cryptography and cannot verify them from outside.

**What the page does not cover:** server-side session or auth-key storage, encryption at rest, 2FA/SRP handling, logout, update handling and long-lived connections. BucksLink's own controls for those (AES-256-GCM session encryption, never storing codes or passwords, LogOut on disconnect) go beyond what the guidelines ask.

**App-side obligations derived from this review**

| # | Obligation |
|---|---|
| S-1 | Use a maintained MTProto library and keep it current. The installed `telegram` 2.26.22 **is the latest published version** (released 2025-02-12, confirmed 2026-12-17). No newer GramJS release exists to upgrade to. |
| S-2 | Track GramJS security advisories and re-check the version before release. |
| S-3 | For the 5B worker: keep the host clock synchronized (NTP). The guidelines' `msg_id` time-window checks rely on correct time, and a long-lived connection will be rejected or reconnected if the clock drifts. |

## 7. Dependency audit (found during A3; not fixed, needs owner approval)

`npm audit --omit=dev` on 2026-12-17 reported 4 issues in production dependencies:

| Package | Severity | Fix | Relevance |
|---|---|---|---|
| `next` 15.5.28 (direct), plus `postcss` through it | moderate (next), high (postcss) | **`next` 15.5.31: a patch release, non-breaking** | One Next.js advisory concerns *cross-client response injection in self-hosted apps that forward fetched responses*. **The dashboard proxy routes do exactly that**, so this upgrade is **recommended before 5B**. The postcss issues are build-time CSS processing; low runtime exposure. |
| `zod` 3.x (direct) | high | Only in `zod` 4.x, a **breaking** major upgrade | Memory exhaustion on oversized constrained collections. **Mitigated today:** the API caps request bodies at 16 KB before parsing. Plan the v4 migration separately. |
| `semver` (transitive) | moderate | `npm audit fix` (non-breaking) | ReDoS in range parsing. Used by tooling, not by request handling. |

### 7a. Update 2026-12-17: `next` upgraded to 15.5.31 (owner-approved)

**Advisories.**
* All three Next.js advisories are **resolved**: the image-optimizer SVG bypass, the HttpOnly cookie exposure on Edge routes, and the cross-client response injection when forwarding fetched responses.
* `npm audit` still lists `next` as moderate, **only "via postcss"**. Next 15.x bundles `postcss` 8.4.31; the fix needs Next 16 (major).
* The postcss advisories are about XSS and source-map file reads in CSS processing. Our CSS is our own, processed at build time, not user input, so the exposure is low.
* Options: a Next 16 migration, or an npm `overrides` entry for `postcss`. Either needs owner approval.

**Lockfile.** `package-lock.json` was **stale before this change**. It lacked `telegram` 2.26.22 and its 43 transitive packages, although the root `package.json` already required them and they were installed. `npm install` added them. **No new direct dependency was introduced**; the lockfile now matches the installed tree.

**Verification.**
* 89/89 tests, typecheck, lint and build pass (21 routes, Next 15.5.31).
* A fixture-mode browser smoke test through the dashboard proxies passed: login, `me`, messages, signals, send-code, sign-in, sync, disconnect, logout, then 401 after logout.
* A foreign-origin POST is still refused (403).

**Remaining audit items** (production deps, 2026-12-17):
* `postcss` (via next): high, needs Next 16 or an override;
* `zod` 3: high, needs the v4 major; mitigated by the 16 KB body cap;
* `semver` (transitive): moderate, `npm audit fix`, non-breaking.

## 8. Owner decisions (2026-12-17)

These were given by the owner in a guided walkthrough with Claude.

| Item | Decision |
|---|---|
| **C1–C8** | **Accepted in full.** These are now 5B acceptance criteria. |
| **Q1 — storing message text** | Text is stored only as long as strictly needed: **90 days**, then erased (see retention policy R1). |
| **Q2 — sponsored messages (3.3)** | **Keep showing raw message text** in the dashboard, visible only to signed-in members of the owner's own workspace, for checking signals. Clause 3.3 is treated as **not applicable** to this personal, non-feed tool. **Revisit** if anyone other than the owner ever uses BucksLink. Legal advice is still recommended. |
| **Q3 — account risk** | **Main account, listen only.** The owner has a single Telegram account, which is a member of the private channels to be monitored. The owner **accepts** Telegram's monitoring of third-party-client logins. Mitigations: listen only (C3, C6), minimal call volume, ingestion off by default, appeals via recover@telegram.org. |

**Alternative considered and rejected.** Copying or forwarding messages from private channels into a group the owner controls. Reasons:
* it would **increase** activity on the same observed account, because the account would read *and* send;
* it would bypass the forwarding and saving restrictions of protected channels;
* republishing paid content risks breaching channel rules and copyright;
* it violates condition **C6** (no sending or forwarding).
