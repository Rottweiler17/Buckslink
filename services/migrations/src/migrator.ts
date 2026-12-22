/**
 * Applies database/migrations in order and records each one in schema_migrations (audit item D6).
 *
 * - Each migration and its record are one transaction, so a failure leaves neither behind.
 * - A database that was migrated by hand is never migrated again from the start: recordExisting()
 *   checks that each migration's objects are really there and only then records it. This matters
 *   because re-running 003 would reset the seeded users' passwords.
 * - A file that changed after it was applied stops everything.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';

export interface MigrationFile { version: string; name: string; sql: string; checksum: string }
export interface AppliedMigration { version: string; checksum: string; appliedAt: Date; recordedOnly: boolean }
export type MigrationState = 'applied' | 'recorded' | 'pending' | 'changed';

export class MigrationError extends Error {}

/** Any number works, as long as every runner uses the same one. */
const LOCK_KEY = 5_208_001;

/** One object that exists only after the migration ran. A migration added later needs no entry: the runner applies it. */
const EVIDENCE: Record<string, string> = {
  '001': `SELECT to_regclass('signal_revisions') IS NOT NULL AS ok`,
  '002': `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('signals') AND attname = 'last_action_type' AND NOT attisdropped) AS ok`,
  '003': `SELECT to_regclass('user_sessions') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('telegram_sources') AND attname = 'workspace_id' AND NOT attisdropped) AS ok`,
  '004': `SELECT to_regclass('telegram_discovered_channels') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('telegram_sources') AND conname = 'uq_workspace_telegram_source') AS ok`,
  '005': `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('telegram_connections') AND attname = 'attempt_count' AND NOT attisdropped) AS ok`,
  '006': `SELECT to_regclass('telegram_ingest_gaps') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('telegram_connections') AND attname = 'update_seq' AND NOT attisdropped) AS ok`,
  '007': `SELECT to_regclass('idx_signals_updated_at') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('message_revisions') AND attname = 'content_purged_at' AND NOT attisdropped) AS ok`,
  '008': `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('signal_revisions') AND conname = 'uq_signal_revision_number') AS ok`,
};

export async function loadMigrations(directory: string): Promise<MigrationFile[]> {
  const names = (await readdir(directory)).filter((n) => n.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const version = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name)?.[1];
    if (!version) throw new MigrationError(`Unexpected file name: ${name}. Use 009_short_name.sql.`);
    if (files.some((f) => f.version === version)) throw new MigrationError(`Two migrations have the number ${version}.`);
    // Git may check files out with either line ending.
    const sql = (await readFile(join(directory, name), 'utf8')).replace(/\r\n/g, '\n');
    files.push({ version, name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return files;
}

async function hasLedger(client: PoolClient): Promise<boolean> {
  return (await client.query<{ ok: boolean }>(`SELECT to_regclass('schema_migrations') IS NOT NULL AS ok`)).rows[0].ok;
}

/** undefined: this database has no record of its migrations yet. */
export async function readLedger(client: PoolClient): Promise<Map<string, AppliedMigration> | undefined> {
  if (!await hasLedger(client)) return undefined;
  const rows = await client.query<{ version: string; checksum: string; applied_at: Date; recorded_only: boolean }>(
    'SELECT version, checksum, applied_at, recorded_only FROM schema_migrations ORDER BY version');
  return new Map(rows.rows.map((r) => [r.version, { version: r.version, checksum: r.checksum, appliedAt: r.applied_at, recordedOnly: r.recorded_only }]));
}

export function stateOf(file: MigrationFile, ledger: ReadonlyMap<string, AppliedMigration>): MigrationState {
  const row = ledger.get(file.version);
  if (!row) return 'pending';
  if (row.checksum !== file.checksum) return 'changed';
  return row.recordedOnly ? 'recorded' : 'applied';
}

/** Which migrations' objects are present. Read-only. */
export async function detectExisting(client: PoolClient, files: readonly MigrationFile[]): Promise<Map<string, boolean>> {
  const found = new Map<string, boolean>();
  for (const { version } of files) {
    const query = EVIDENCE[version];
    if (query) found.set(version, (await client.query<{ ok: boolean }>(query)).rows[0].ok === true);
  }
  return found;
}

const createLedger = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_only BOOLEAN NOT NULL DEFAULT FALSE  -- true: applied by hand earlier, only recorded here
)`;

async function inTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '5s'`); // do not freeze a running listener
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

const record = (client: PoolClient, file: MigrationFile, recordedOnly: boolean) =>
  client.query('INSERT INTO schema_migrations (version, name, checksum, recorded_only) VALUES ($1, $2, $3, $4)', [file.version, file.name, file.checksum, recordedOnly]);

/** For a database migrated by hand: records what is already there and runs no migration. */
export async function recordExisting(client: PoolClient, files: readonly MigrationFile[]): Promise<string[]> {
  return inTransaction(client, async () => {
    if (await hasLedger(client)) throw new MigrationError('This database already has a migration record.');
    const present = await detectExisting(client, files);
    if (!present.get('001')) throw new MigrationError('This database is empty: there is nothing to record. Use db:migrate.');
    const missing = files.findIndex((f) => !present.get(f.version));
    const existing = missing === -1 ? files : files.slice(0, missing);
    const later = files.slice(existing.length).find((f) => present.get(f.version));
    if (later) throw new MigrationError(`Migration ${later.version} is present but ${files[missing].version} is not. Fix this by hand first.`);
    await client.query(createLedger);
    for (const file of existing) await record(client, file, true);
    return existing.map((f) => f.version);
  });
}

/** Applies pending migrations in order. Returns the versions it applied. */
export async function migrate(client: PoolClient, files: readonly MigrationFile[]): Promise<string[]> {
  const applied: string[] = [];
  for (const file of files) {
    const ran = await inTransaction(client, async () => {
      const ledger = await readLedger(client);
      if (!ledger && (await detectExisting(client, files)).get('001')) {
        throw new MigrationError('This database was migrated by hand and has no record. Run db:record first.');
      }
      if (ledger) check(files, ledger);
      if (ledger?.has(file.version)) return false;
      await client.query(createLedger);
      await client.query(file.sql);
      await record(client, file, false);
      return true;
    });
    if (ran) applied.push(file.version);
  }
  return applied;
}

function check(files: readonly MigrationFile[], ledger: ReadonlyMap<string, AppliedMigration>): void {
  const changed = files.find((f) => stateOf(f, ledger) === 'changed');
  if (changed) throw new MigrationError(`${changed.name} changed after it was applied. Restore it and put the change in a new migration.`);
  const unknown = [...ledger.keys()].find((v) => !files.some((f) => f.version === v));
  if (unknown) throw new MigrationError(`The database has migration ${unknown}, but its file is missing.`);
  const last = [...ledger.keys()].sort().at(-1);
  const skipped = files.find((f) => last !== undefined && f.version < last && !ledger.has(f.version));
  if (skipped) throw new MigrationError(`${skipped.name} is numbered before ${last}, which is already applied. Give it a new number.`);
}
