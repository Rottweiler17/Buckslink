# Signal updates and open leftovers (completion report, 2026-12-22)

## What was wrong
Checked with invented messages after the results tab was built, because misread updates make win rates wrong.

| Problem | Effect | Now |
|---|---|---|
| A complete signal ending with advice ("Move SL to entry after TP1") was treated as an update | **The signal was never created** | Created as a signal; the advice is ignored |
| "after TP1" was read as a take-profit at price 1 | Wrong target on the signal | A target number alone is never a price |
| "Do not close now" was read as CLOSE | Signal closed by mistake | Ignored |
| Take-profit updates had no rule | "New TP 2660" ignored | Read, stored and used in results |
| Many wordings were missed: "Change SL to", "Move stop loss to", "Close gold now", "Closed at", "TP1 done", "TP1 ✅" | Updates ignored | Read |

## Rules
- Negations, possibilities and conditions ("don't", "may", "will", "if", "after TP1", "later") are not instructions for now.
- Market talk such as "daily close above 2650" is ignored.
- "Change TP2 to 2670" changes only TP2. "New TP 2660" replaces the whole list.
- One message can move the stop-loss and the take-profit together.
- A new take-profit on the wrong side of the stop-loss is refused and marked ambiguous.
- In results, a new take-profit counts from when it was posted. Targets already reached stay reached.
- Everything is fixed rules on your own computer. No AI reads the messages.

## Other leftovers closed
- **Production build:** passes. Run in a separate copy, so the owner's dashboard was not touched. It had not been run since step 5 of milestone 5B.
- **Fixture mode with sign-in off:** `/api/auth/me` now answers instead of hanging.

## Limits
- Messages stored before this change are not read again. The new rules apply to new and edited messages.
- "TP1 hit" from a channel is noted but not trusted: results come from prices only.
- Unusual wording or other languages can still be missed. English only.

## Verification
- `tests/signal-updates.test.ts` (9 tests), all other tests, PostgreSQL integration, type checks and lint.
- Old and new readers compared on the 26 stored messages, counts only: no entry changed; 2 messages that were ignored are now noted as "target or stop hit".

## Migration 008 (audit items D2 and D4): applied 2026-12-22
Approved by the owner. [008_source_workspace_and_revision_unique.sql](../database/migrations/008_source_workspace_and_revision_unique.sql) adds two rules:
- Every channel must belong to a workspace.
- A signal cannot have two revisions with the same number.

Tested first in a temporary schema holding the key columns of the real rows (applied twice, undone, applied again), and with a new integration test that both rules reject bad rows. Then applied to `buckslink` in one transaction. All 8 channels and 11 signal revisions were identical before and after. The temporary schema was removed. The undo statements are in the file.

Still open: D3 (misleading column name), D6 (no migration runner) and the other owner decisions in [milestone-5b-closeout-report.md](milestone-5b-closeout-report.md#still-open-owner-decisions-carried-over-not-started).
