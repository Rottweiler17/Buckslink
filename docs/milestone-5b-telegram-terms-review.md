# Milestone 5B — Telegram Terms Review (DRAFT, needs owner sign-off)

**Date:** 2026-12-17
**Status:** **DRAFT.** This is an engineering compliance review, **not legal advice**. Owner sign-off is required before any 5B code. Consider legal advice for the open questions in §4.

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
| **API ToS 1.1** | Guard user privacy with utmost care; follow the Security Guidelines | Encrypted sessions, auth enforced, RBAC, masked phone number | ✅ Compliant for current scope. The Security Guidelines are not yet reviewed (action A3). |
| **API ToS 1.3** | Basic Telegram features must keep working for the user and their contacts | Passive receive only | ✅ Nothing is altered. |
| **API ToS 1.4** | Do not interfere with basic functionality: no acting without the user's knowledge, no breaking self-destruct, no tampering with online/last-seen, read status ("ghost mode") or typing | Worker must **never** call read-history or mark-read, never set online/offline status, never send typing indicators | ✅ **Compliant by design, if enforced.** This becomes a hard rule in ADR-003, backed by a code test that bans those calls. |
| **API ToS 2.1** | Each app uses its own `api_id` | Owner's own `api_id` from `.env` | ✅ |
| **API ToS 2.2** | Users must be told prominently that the app uses the Telegram API | Not shown yet | ⚠️ **Action A1:** add a dashboard notice. |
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
| A1 | Add the Telegram-API transparency notice to the dashboard (2.2) |
| A2 | ~~Confirm that no Telegram logo or trademark is used in the UI (2.4).~~ ✅ Checked 2026-12-17: no Telegram logo, SVG or telegram.org image assets in `apps/dashboard/app`. |
| A3 | Read the Telegram Security Guidelines (1.1) and record any requirements |
| A4 | Owner signs off on §3 conditions C1–C8 and answers Q1–Q3 |

**Owner sign-off:** ☐ Approved ☐ Approved with changes ☐ Not approved. Date: ____
