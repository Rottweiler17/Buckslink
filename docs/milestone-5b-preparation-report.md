# Report — Milestone 5B Preparation (planning only)

**Date:** 2026-12-17
**Scope:** The owner-approved "5B preparation" step: a terms review, an ingestion-worker ADR and a retention policy.
* **No ingestion code was written.**
* No schema change, and no change to Telegram behaviour.
* 5B itself is **not approved yet**.

## Deliverables (all DRAFT, awaiting owner sign-off)

| Document | Purpose | Owner input needed |
|---|---|---|
| [milestone-5b-telegram-terms-review.md](milestone-5b-telegram-terms-review.md) | Clause-by-clause review of the Telegram API ToS, the Content Licensing & AI terms and the api_id rules (fetched 2026-12-17) against the proposed 5B scope. Defines conditions C1–C8. | Sign off C1–C8; answer Q1 (storing text is "strictly required"?), Q2 (sponsored messages, clause 3.3) and Q3 (account-monitoring risk) |
| [decisions/ADR-003-telegram-ingestion-worker.md](decisions/ADR-003-telegram-ingestion-worker.md) | Separate worker process; allowlist-only; banned read-receipt and status calls with a test; no backfill; bounded gap recovery; advisory lock; opt-in kill switch; migration 006 for checkpoints | Accept the ADR (it is "Proposed" until then) |
| [milestone-5b-data-retention-policy.md](milestone-5b-data-retention-policy.md) | Retention per data class, deletion handling, enforcement items | Decisions R1–R6 |

## Key findings from the terms review

1. **The AI ban covers "deployment", not only training** (API ToS 1.5 and the Content Licensing terms). Deterministic parsing complies. **Any future AI or LLM use on Telegram data stays prohibited**, even inference.
2. **Read status must not be tampered with** (1.4). The worker must never mark messages read or change online or typing status. This is enforced by a test in ADR-003.
3. **Data is licensed only "to the extent strictly required"**, which is why the retention policy purges raw text after a window.
4. **Accounts using unofficial clients are automatically monitored.** That is an inherent risk; minimal API volume reduces it.
5. **Open legal interpretation: sponsored messages (3.3).** The proposed position is that BucksLink shows derived signals, not a channel feed. Legal advice is recommended.
6. **Transparency (2.2):** the dashboard must say it uses the Telegram API (action A1).
7. **Branding (2.4):** checked; no Telegram logo is used (A2 ✅).

The terms pages carry **no "last updated" date**. Re-check them before release.

## Remaining actions before any 5B code

* **A1:** add a Telegram-API transparency notice to the dashboard.
* **A3:** read the Telegram Security Guidelines.
* **A4:** owner sign-off on all three documents.
* Approve migration 006 (`telegram_ingest_state`) when 5B implementation starts.

## Update 2026-12-17: A1 and A3 done

**A1 (transparency notice, ToS 2.2)**
* The sign-in screen now states that BucksLink uses the Telegram API and is not made or endorsed by Telegram.
* The Telegram tab has a "How BucksLink uses Telegram" panel covering what is stored, what is not done, security, and disconnect.
* Files: `apps/dashboard/app/page.tsx`, `login-screen.tsx`, `styles.css`.
* Checks: build (21 routes), lint and dashboard typecheck pass. The notice was confirmed in the browser in fixture mode.

**A3 (Security Guidelines)**
* The guidelines are wire-protocol checks performed by GramJS. GramJS 2.26.22 is the latest release.
* App-side obligations S-1 to S-3 are recorded in the terms review §6, including clock sync for the 5B worker.

**Found during A3 (not fixed; owner approval needed):** `npm audit` flags issues in production dependencies. See terms review §7.
* **Recommended now:** upgrade `next` from 15.5.28 to 15.5.31. This patch fixes an advisory that affects apps forwarding fetched responses, which the dashboard proxies do.
* `zod` v4 is a breaking upgrade. The current risk is mitigated by the 16 KB body cap.

**Remaining before 5B code:** A4, owner sign-off on the terms review (C1–C8, Q1–Q3), ADR-003 and the retention policy (R1–R6).

## Update 2026-12-17: `next` 15.5.28 → 15.5.31 (owner-approved)

* All three Next.js advisories are fixed, including response injection, which affected the dashboard proxies.
* `package-lock.json` was stale: it was missing `telegram` and 43 sub-dependencies already in `package.json`. It is now consistent, with no new direct dependencies.
* Remaining: `postcss` through `next` (needs Next 16 or an override), `zod` v4 (breaking) and `semver` (non-breaking fix).
* Tests 89/89, build, lint and typecheck pass. The browser smoke test passed.

Details: [terms review §7a](milestone-5b-telegram-terms-review.md).
