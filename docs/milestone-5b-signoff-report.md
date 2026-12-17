# Report — Milestone 5B Sign-Off Walkthrough

**Date:** 2026-12-17
**Scope:** A guided walkthrough of the owner decisions for the three 5B preparation documents. **Documentation only:** no code, schema or data changed.

## Decisions

| Area | Decision |
|---|---|
| Terms review C1–C8 | Accepted in full. These are the 5B acceptance criteria. |
| Q1 / R1: message text | Kept 90 days |
| Q2: sponsored messages (3.3) | Keep showing raw text to workspace members. Clause 3.3 is treated as not applicable to this personal tool; revisit if multi-user. Legal advice is still advised. |
| Q3: Telegram account | **Main account, listen only.** The owner accepts Telegram's monitoring risk. |
| R2: signals | **Deleted 90 days after the last update.** The owner chose this over the recommended "keep until deleted", so there is no long-term signal history. |
| R3: group senders | Store nothing |
| R4: deleted source message | New `SOURCE_DELETED` signal status (migration) |
| R5: disabling a source | Data follows the normal 90-day schedule |
| R6: logs | 30 days |
| ADR-003 | Accepted. Catch-up is capped at 24 hours / 500 messages per chat. Migration 006 and the `SOURCE_DELETED` migration are approved in principle; the SQL is reviewed at implementation. |

**Owner suggestion declined on compliance grounds.** The owner suggested copying or forwarding messages from private channels into a group they own. This was **not adopted**:
* it would add activity, both reading and sending, on the same monitored account;
* it would bypass forwarding protections on private channels;
* republishing paid content risks breaching channel rules and copyright;
* it violates C6.

The owner then chose to listen only with the main account.

## Docs updated

| File | Change |
|---|---|
| `docs/milestone-5b-telegram-terms-review.md` | Signed off; new §8 with the decisions |
| `docs/milestone-5b-data-retention-policy.md` | Rewritten as the approved policy. Because of the R2 choice, the purge rules now delete expired signals and messages, and tombstone messages still referenced by a live signal. |
| `docs/decisions/ADR-003-telegram-ingestion-worker.md` | Accepted, with the owner-confirmed parameters |
| `docs/compliance.md` | §6.3 items 1 and 2 closed |
| `docs/milestone-5a-status.md` | All 5B gates marked as met |
| `docs/functional-parity-roadmap.md` | M5B entry gates met; awaiting the go-ahead |

## Status

**All 5B entry gates are met:**
* 5A closed;
* terms review signed off;
* ADR-003 accepted;
* D1 fixed;
* retention policy approved.

**5B implementation has not started** and needs the owner's explicit go-ahead.

## Still open (not 5B blockers)

* **Owner decisions:**
  * phone number at rest;
  * pruning channels the account has left;
  * the discovery cap;
  * the remaining dependency upgrades (`postcss` via Next 16, `zod` v4, `semver`).
* **User-facing privacy notice:** needed only if others ever use BucksLink.
