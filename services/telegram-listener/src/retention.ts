/**
 * Manual run of the 90-day retention purge (retention policy §4). The ingestion worker also runs it daily.
 *
 *   npm run retention:run -- --dry-run   # counts only; changes nothing (transaction rolled back)
 *   npm run retention:run                # purges
 *
 * Postgres mode only. Prints counts, never content.
 */
import 'dotenv/config';
import { PostgresObservatoryRepository } from './postgres-repository.js';
import { RETENTION_DAYS } from './repository.js';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  if (process.env.PIPSYNC_MODE !== 'postgres' || !process.env.DATABASE_URL) {
    console.log(JSON.stringify({ event: 'retention.refused', reason: 'requires PIPSYNC_MODE=postgres and DATABASE_URL' }));
    process.exitCode = 1;
    return;
  }
  const repository = new PostgresObservatoryRepository(process.env.DATABASE_URL);
  try {
    const result = await repository.runRetention({ now: new Date(), retentionDays: RETENTION_DAYS, dryRun });
    console.log(JSON.stringify({ event: dryRun ? 'retention.dry_run' : 'retention.completed', retentionDays: RETENTION_DAYS, ...result }));
  } finally {
    await repository.close();
  }
}

void main().catch((error: unknown) => {
  console.log(JSON.stringify({ event: 'retention.failed', code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') }));
  process.exitCode = 1;
});
