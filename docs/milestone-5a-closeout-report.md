# Milestone 5A — Close-Out Report

**Date:** 2026-12-17
**Milestone:** 5A, Telegram account connection and channel discovery (read-only)
**Result:** ✅ **Closed**

## Closing evidence

**Real-account test.**
* Run by the owner on their own Telegram account. The owner reported that every step worked without error:
  1. sign in;
  2. phone, then code, then 2FA where applicable;
  3. channel sync;
  4. allowlisting;
  5. disconnect;
  6. the session no longer listed in Telegram → Devices.
* Claude did not observe the test directly. Codes and passwords were never shared.

**Read-only database check after the test** (counts only, no personal data):

| Check | Result | Meaning |
|---|---|---|
| `telegram_connections` | 0 rows | No session or flow ciphertext remains |
| `telegram_discovered_channels` | 0 rows | The directory was cleared |
| `telegram_sources` | 3 disabled at the disconnect time; 2 older sources, not from discovery, still enabled | Matches the designed behaviour: only sources discovered through the account are disabled |

**Automated baseline** (2026-12-17): `npm test` 82/82, `npm run test:integration` 16/16, typecheck, lint and build clean.

## Docs updated in this step

| File | Change |
|---|---|
| `docs/milestone-5a-status.md` | Marked closed, with the evidence above |
| `docs/feature-matrix.md` | The three Telegram rows changed from "implemented, not live-verified" to "implemented and tested", with live verification on 2026-12-17 |
| `docs/functional-parity-roadmap.md` | M5A marked closed; the 5B gate's first condition marked met |
| `docs/implementation-plan.md` | Real-account verification recorded |

No code, schema or data was changed.

## Carried forward (not blockers for 5A)

* **Owner decisions:**
  * whether to encrypt the stored phone number;
  * whether a sync should remove channels the account has left;
  * whether 1,000 dialogs is the right discovery cap.
* **Audit findings:** S4, S5, S6, D1, D2, D3, D4, D6. **D1 is a hard prerequisite for 5B.**
* **Other 5B entry gates:**
  * a Telegram API Terms re-review;
  * an ADR for the ingestion worker;
  * a data-retention policy.
