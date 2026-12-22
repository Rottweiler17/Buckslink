/** Migration runner, in temporary schemas that are removed afterwards. */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool, type PoolClient } from 'pg';
import { detectExisting, loadMigrations, migrate, readLedger, recordExisting, stateOf, type MigrationFile } from '../../services/migrations/src/migrator.js';

const url = process.env.PIPSYNC_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const directory = resolve(process.cwd(), 'database/migrations');
const extra = (version: string, sql: string): MigrationFile => ({ version, name: `${version}_synthetic.sql`, sql, checksum: `synthetic-${version}-${sql.length}` });

async function inSchema(run: (client: PoolClient, files: MigrationFile[]) => Promise<void>): Promise<void> {
  const schema = `pipsync_mig_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    await run(client, await loadMigrations(directory));
  } finally {
    await client.query('RESET search_path');
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    client.release();
    await pool.end();
  }
}

const options = url ? {} : { skip: 'No PostgreSQL database configured.' };

test('migrations: an empty database gets all of them once, in order', options, async () => {
  await inSchema(async (client, files) => {
    const versions = files.map((f) => f.version);
    assert.deepEqual(await migrate(client, files), versions);
    assert.deepEqual(await migrate(client, files), []);
    const ledger = (await readLedger(client))!;
    assert.ok(files.every((f) => stateOf(f, ledger) === 'applied'));
    assert.ok([...(await detectExisting(client, files)).values()].every(Boolean), 'the evidence checks match the real migrations');
  });
});

test('migrations: a hand-migrated database is recorded without running anything', options, async () => {
  await inSchema(async (client, files) => {
    for (const file of files.slice(0, 5)) await client.query(file.sql);
    await client.query(`UPDATE users SET password_hash = 'changed-by-owner'`);
    await assert.rejects(migrate(client, files), /Run db:record first/);
    assert.deepEqual(await recordExisting(client, files), ['001', '002', '003', '004', '005']);
    await assert.rejects(recordExisting(client, files), /already has a migration record/);
    assert.deepEqual(await migrate(client, files), files.slice(5).map((f) => f.version));
    const users = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM users WHERE password_hash <> 'changed-by-owner'`);
    assert.equal(users.rows[0].n, 0, 'passwords were not reset');
  });
});

test('migrations: a failure leaves nothing behind, and unsafe changes are refused', options, async () => {
  await inSchema(async (client, files) => {
    await assert.rejects(recordExisting(client, files), /empty/);
    await migrate(client, files);
    const broken = extra('900', 'CREATE TABLE half_done (id INT); SELECT * FROM does_not_exist;');
    await assert.rejects(migrate(client, [...files, broken]), { code: '42P01' });
    assert.equal((await client.query(`SELECT to_regclass('half_done') AS t`)).rows[0].t, null);
    assert.equal((await readLedger(client))!.has('900'), false);

    await assert.rejects(migrate(client, files.map((f, i) => (i === 2 ? { ...f, checksum: 'edited' } : f))), /changed after it was applied/);
    await assert.rejects(migrate(client, files.slice(0, -1)), /file is missing/);
    await migrate(client, [...files, extra('901', 'SELECT 1')]);
    await assert.rejects(migrate(client, [...files, extra('900', 'SELECT 1'), extra('901', 'SELECT 1')]), /Give it a new number/);
  });
});
