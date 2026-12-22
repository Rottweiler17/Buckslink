# Net result in R, and a migration runner (completion report, 2026-12-22)

## 1. Net result in R
A win rate alone can mislead: many small wins and a few full losses still lose money. **Signal Results** now also shows each signal's result, and each channel's total, in R.

**1R is the amount risked:** the distance from the entry to the stop-loss. -1R is a full stop-loss; +2R is twice the risk.

| Topic | Rule |
|---|---|
| Several take-profits | The position is split into equal parts, one per target |
| Stop-loss hit | Parts not at target exit at the stop, or at the opening price if the market opened beyond it |
| Closed by the channel, or 7 days over | Remaining parts exit at the price at that moment |
| Stop-loss moved later | The risk stays what it was at entry |
| Running or unclear | No R, and not in the total |
| "Close half" messages | Not applied. The equal-parts rule is used instead |

The equal split is a default for this version; the owner can change it. Spread, commission and swap are not included. As before, everything is worked out on demand and nothing is saved.

## 2. Migration runner (audit item D6)
| Command | What it does |
|---|---|
| `npm run db:status` | Shows what is applied and pending. Read-only |
| `npm run db:record` | Once, for a database migrated by hand: records what is already there. **Runs no migration** |
| `npm run db:migrate` | Applies pending migrations in order |

Safety:
- Each migration and its record are one transaction. A failure leaves nothing behind.
- It refuses to run on a hand-migrated database that has not been recorded. Re-running 003 would reset passwords.
- It refuses if an applied file was changed, is missing, or a new one is numbered out of order.
- It gives up after 5 seconds if a table is busy, so it cannot freeze the listener. Two runners cannot overlap.
- It never prints the connection string.

`db:record` and `db:migrate` create one new table, `schema_migrations` (version, name, checksum, time, and whether it was only recorded).

**Recorded on `buckslink` on 2026-12-22, 23:25 IST:** 001–008 are marked as recorded, no migration was run, and `db:migrate` reports nothing to apply.

## Verification
- New R test (10 cases), and `tests/integration/migrations.test.ts` (3 tests in temporary schemas, removed afterwards): empty database, hand-migrated database, passwords not reset, failure rollback, refused changes.
- All 267 tests, type checks and lint pass.
- Browser: separate copy with invented signals. A channel with a 67% win rate showed -0.7R and one with 50% showed +2R, as expected.

## Main files
`services/signal-engine/src/result-evaluator.ts`, `services/market-data/src/signal-results.ts`, `apps/dashboard/app/results-panel.tsx`, `services/migrations/src/migrator.ts`, `services/migrations/src/cli.ts`.
