import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PostgresObservatoryRepository } from '../../services/telegram-listener/src/postgres-repository.js';

const testDatabaseUrl = process.env.PIPSYNC_TEST_DATABASE_URL;

if (!testDatabaseUrl) {
  test('PostgreSQL repository integration tests require PIPSYNC_TEST_DATABASE_URL', { skip: 'No disposable PostgreSQL database configured.' }, () => {});
} else {
  const schema = `pipsync_it_${randomUUID().replaceAll('-', '')}`;
  const quotedSchema = `"${schema}"`;
  const source = { telegramChatId: '910000000001', displayTitle: 'Synthetic integration source', enabled: true };
  const firstEvent = { kind: 'new' as const, sourceTelegramChatId: source.telegramChatId, telegramMessageId: '1', text: 'SELL XAUUSD @ 4185', messageAt: '2026-10-22T10:00:00.000Z' };
  let admin: Pool;
  let repository: PostgresObservatoryRepository;

  before(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    const migration = await readFile(resolve(process.cwd(), 'database/migrations/001_initial_observatory.sql'), 'utf8');
    await admin.query(`SET search_path TO ${quotedSchema}`);
    await admin.query(migration);
    repository = new PostgresObservatoryRepository(testDatabaseUrl, schema);
  });
  after(async () => {
    await repository.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await admin.end();
  });

  test('enforces source allowlisting and persists a message', async () => {
    assert.equal(await repository.ingest(firstEvent), undefined);
    await repository.upsertSource(source);
    const result = await repository.ingest(firstEvent);
    assert.equal(result?.operation, 'inserted');
    assert.equal((await repository.listMessages(10)).length, 1);
  });

  test('deduplicates new and repeated edit events without adding revisions', async () => {
    const duplicate = await repository.ingest(firstEvent);
    assert.equal(duplicate?.operation, 'duplicate');
    const edit = { ...firstEvent, kind: 'edit' as const, text: 'SELL XAUUSD @ 4185\nSL 4193', editedAt: '2026-10-22T10:01:00.000Z' };
    assert.equal((await repository.ingest(edit))?.revision.revisionNumber, 2);
    assert.equal((await repository.ingest(edit))?.operation, 'duplicate');
    const count = await admin.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${quotedSchema}.message_revisions`);
    assert.equal(count.rows[0].count, '2');
  });

  test('serializes concurrent edits and lists newest message only once', async () => {
    const editOne = { ...firstEvent, kind: 'edit' as const, text: 'SELL XAUUSD @ 4185\nTP1 4178', editedAt: '2026-10-22T10:02:00.000Z' };
    const editTwo = { ...firstEvent, kind: 'edit' as const, text: 'SELL XAUUSD @ 4185\nTP1 4170', editedAt: '2026-10-22T10:03:00.000Z' };
    const results = await Promise.all([repository.ingest(editOne), repository.ingest(editTwo)]);
    assert.deepEqual(results.map((result) => result?.revision.revisionNumber).sort(), [3, 4]);
    const messages = await repository.listMessages(1);
    assert.equal(messages.length, 1);
    const revisions = await admin.query<{ revision_number: number }>(`SELECT revision_number FROM ${quotedSchema}.message_revisions ORDER BY revision_number`);
    assert.deepEqual(revisions.rows.map((row) => row.revision_number), [1, 2, 3, 4]);
  });

  test('rolls back a failed write transaction', async () => {
    await assert.rejects(repository.ingest({ ...firstEvent, telegramMessageId: '2', messageAt: 'not-a-timestamp' }));
    const messageCount = await admin.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${quotedSchema}.telegram_messages WHERE telegram_message_id = 2`);
    assert.equal(messageCount.rows[0].count, '0');
  });

  test('persists across repository instances (restart recovery)', async () => {
    const restarted = new PostgresObservatoryRepository(testDatabaseUrl, schema);
    try {
      const messages = await restarted.listMessages(10);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].telegramMessageId, '1');
    } finally { await restarted.close(); }
  });
}
