/**
 * npm run db:status    what is applied and what is pending (read-only)
 * npm run db:record    once, for a database migrated by hand: record what is there, run nothing
 * npm run db:migrate   apply pending migrations
 *
 * Never prints the connection string.
 */
import 'dotenv/config';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { detectExisting, loadMigrations, migrate, MigrationError, readLedger, recordExisting, stateOf } from './migrator.js';

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!command || !['status', 'record', 'migrate'].includes(command)) throw new MigrationError('Use status, record or migrate.');
  if (!process.env.DATABASE_URL) throw new MigrationError('DATABASE_URL is not set.');
  const files = await loadMigrations(resolve(process.cwd(), 'database/migrations'));
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    if (command === 'record') {
      console.log(`Recorded, nothing was run: ${(await recordExisting(client, files)).join(', ')}`);
    } else if (command === 'migrate') {
      const applied = await migrate(client, files);
      console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'Nothing to apply.');
    } else {
      const ledger = await readLedger(client);
      const present = ledger ? undefined : await detectExisting(client, files);
      if (!ledger) console.log('This database has no migration record yet. Judged from the tables:');
      for (const file of files) console.log(`${ledger ? stateOf(file, ledger) : present!.get(file.version) ? 'present' : 'not found'}`.padEnd(11), file.name);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  // Database errors can quote row data, so only their code is shown.
  console.error(error instanceof MigrationError ? error.message : `Failed, nothing was changed by this step. Code: ${(error as { code?: string })?.code ?? 'unknown'}`);
  process.exitCode = 1;
});
