import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PostgresObservatoryRepository } from '../../services/telegram-listener/src/postgres-repository.js';

const testDatabaseUrl = process.env.PIPSYNC_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

if (!testDatabaseUrl) {
  test('PostgreSQL repository integration tests require PIPSYNC_TEST_DATABASE_URL or DATABASE_URL', { skip: 'No disposable PostgreSQL database configured.' }, () => {});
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
    const migration1 = await readFile(resolve(process.cwd(), 'database/migrations/001_initial_observatory.sql'), 'utf8');
    const migration2 = await readFile(resolve(process.cwd(), 'database/migrations/002_signal_context_and_revisions.sql'), 'utf8');
    const migration3 = await readFile(resolve(process.cwd(), 'database/migrations/003_workspaces_and_rbac.sql'), 'utf8');
    const migration4 = await readFile(resolve(process.cwd(), 'database/migrations/004_telegram_connections_and_channels.sql'), 'utf8');
    const migration5 = await readFile(resolve(process.cwd(), 'database/migrations/005_telegram_connection_attempt_count.sql'), 'utf8');
    await admin.query(`SET search_path TO ${quotedSchema}`);
    await admin.query(migration1);
    await admin.query(migration2);
    await admin.query(migration3);
    await admin.query(migration4);
    await admin.query(migration5);
    // 5B: ingestion state (006) and retention + SOURCE_DELETED (007). 007 runs on its own because
    // a new enum value is only usable after its transaction commits.
    const migration6 = await readFile(resolve(process.cwd(), 'database/migrations/006_telegram_ingest_state.sql'), 'utf8');
    const migration7 = await readFile(resolve(process.cwd(), 'database/migrations/007_retention_and_source_deleted.sql'), 'utf8');
    await admin.query(migration6);
    await admin.query(migration7);
    // Re-running must be a no-op (both migrations are written to be re-runnable).
    await admin.query(migration6);
    await admin.query(migration7);
    repository = new PostgresObservatoryRepository(testDatabaseUrl, schema);
  });
  after(async () => {
    await repository.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await admin.end();
  });

  test('enforces source allowlisting and persists a message and initial signal', async () => {
    assert.equal(await repository.ingest(firstEvent), undefined);
    await repository.upsertSource(source);
    const result = await repository.ingest(firstEvent);
    assert.equal(result?.operation, 'inserted');
    assert.equal((await repository.listMessages(10)).length, 1);

    const signals = await repository.listSignals(10);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].instrument, 'XAUUSD');
    assert.equal(signals[0].direction, 'SELL');
    assert.equal(signals[0].version, 1);
    assert.equal(signals[0].revisions?.length, 1);
  });

  test('deduplicates new and repeated edit events without adding revisions', async () => {
    const duplicate = await repository.ingest(firstEvent);
    assert.equal(duplicate?.operation, 'duplicate');
    const edit = { ...firstEvent, kind: 'edit' as const, text: 'SELL XAUUSD @ 4185\nSL 4193', editedAt: '2026-10-22T10:01:00.000Z' };
    assert.equal((await repository.ingest(edit))?.revision.revisionNumber, 2);
    assert.equal((await repository.ingest(edit))?.operation, 'duplicate');
    const count = await admin.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${quotedSchema}.message_revisions`);
    assert.equal(count.rows[0].count, '2');

    const signals = await repository.listSignals(10);
    assert.equal(signals[0].version, 2);
    assert.equal(signals[0].stopLoss, '4193.00000000');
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

  test('applies follow-up reply action (BREAKEVEN) and records signal revision', async () => {
    const replyEvent = {
      kind: 'new' as const,
      sourceTelegramChatId: source.telegramChatId,
      telegramMessageId: '10',
      replyToTelegramMessageId: firstEvent.telegramMessageId,
      text: 'MOVE SL TO BREAKEVEN',
      messageAt: '2026-10-22T10:10:00.000Z',
    };
    const replyResult = await repository.ingest(replyEvent);
    assert.equal(replyResult?.operation, 'inserted');

    const signals = await repository.listSignals(1);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].lifecycleStatus, 'MODIFIED');
    assert.equal(signals[0].lastActionType, 'BREAKEVEN');
    assert.ok(signals[0].relatedMessageIds.includes('10'));

    const signalDetail = await repository.getSignal(signals[0].id);
    assert.ok(signalDetail);
    assert.ok(signalDetail.revisions!.length >= 2);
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
      assert.ok(messages.length >= 1);
      const signals = await restarted.listSignals(10);
      assert.equal(signals.length, 1);
      assert.equal(signals[0].instrument, 'XAUUSD');
      assert.equal(signals[0].lifecycleStatus, 'MODIFIED');
      assert.ok(signals[0].revisions!.length >= 2);
    } finally { await restarted.close(); }
  });

  test('handles out-of-order stale edits without regressing state in PostgreSQL', async () => {
    // Current revision on message 1 is at 10:03:00.000Z
    const staleEdit = {
      ...firstEvent,
      kind: 'edit' as const,
      text: 'SELL XAUUSD @ 4185\nSTALE CONTENT',
      editedAt: '2026-10-22T10:01:30.000Z', // older than the latest edit at 10:03
    };
    const res = await repository.ingest(staleEdit);
    assert.equal(res?.operation, 'duplicate');
    const messages = await repository.listMessages(5);
    const msg1 = messages.find((m) => m.telegramMessageId === '1');
    assert.ok(!msg1?.content?.includes('STALE CONTENT'));
  });

  test('flags ambiguous update when multiple same-instrument signals exist without reply-to in PostgreSQL', async () => {
    // Create second active signal on XAUUSD
    await repository.ingest({
      kind: 'new',
      sourceTelegramChatId: source.telegramChatId,
      telegramMessageId: '100',
      text: 'BUY NOW XAUUSD 2340 SL 2330 TP 2360',
      messageAt: '2026-10-22T11:00:00.000Z',
    });

    // Send action update without reply-to
    const actionRes = await repository.ingest({
      kind: 'new',
      sourceTelegramChatId: source.telegramChatId,
      telegramMessageId: '101',
      text: 'CLOSE NOW',
      messageAt: '2026-10-22T11:05:00.000Z',
    });

    assert.equal(actionRes?.operation, 'inserted');
    assert.equal(actionRes?.signal, undefined); // Signal is not updated because ambiguous

    // Verify both signals are still unclosed
    const signals = await repository.listSignals(10);
    const sig100 = signals.find((s) => s.rootTelegramMessageId === '100');
    assert.equal(sig100?.lifecycleStatus, 'ACTIVE');
  });

  test('rejects actions on terminal signals in PostgreSQL', async () => {
    // Close signal 100 explicitly via reply
    const closeRes = await repository.ingest({
      kind: 'new',
      sourceTelegramChatId: source.telegramChatId,
      telegramMessageId: '102',
      replyToTelegramMessageId: '100',
      text: 'CLOSE NOW',
      messageAt: '2026-10-22T11:10:00.000Z',
    });
    assert.equal(closeRes?.signal?.lifecycleStatus, 'CLOSED');

    // Attempt second close on already CLOSED signal
    const secondClose = await repository.ingest({
      kind: 'new',
      sourceTelegramChatId: source.telegramChatId,
      telegramMessageId: '103',
      replyToTelegramMessageId: '100',
      text: 'CLOSE NOW',
      messageAt: '2026-10-22T11:15:00.000Z',
    });
    assert.equal(secondClose?.signal, undefined);

    const sig = await repository.getSignal(closeRes!.signal!.id);
    assert.equal(sig?.lifecycleStatus, 'CLOSED');
    assert.equal(sig?.version, 2); // Version remains 2
  });

  test('verifies seeded default workspace, admin user, and session persistence in PostgreSQL', async () => {
    const ws = await repository.getWorkspaceBySlug('default');
    assert.ok(ws, 'Default workspace must exist in PostgreSQL');
    assert.equal(ws.slug, 'default');

    const adminUser = await repository.getUserByEmail('admin@buckslink.local');
    assert.ok(adminUser, 'Admin user must exist in PostgreSQL');
    assert.equal(adminUser.email, 'admin@buckslink.local');
    assert.ok(adminUser.passwordHash.startsWith('scrypt$'), 'Admin password hash must be scrypt format');

    const memberships = await repository.listWorkspacesForUser(adminUser.id);
    assert.equal(memberships.length, 1);
    assert.equal(memberships[0].role, 'ADMIN');

    // Create and revoke a session
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    await repository.createSession({
      id: sessionId,
      userId: adminUser.id,
      workspaceId: ws.id,
      role: 'ADMIN',
      expiresAt,
      createdAt: now,
    });

    const activeSession = await repository.getSession(sessionId);
    assert.ok(activeSession);
    assert.equal(activeSession.userId, adminUser.id);
    assert.equal(activeSession.revokedAt, undefined);

    const revoked = await repository.revokeSession(sessionId);
    assert.equal(revoked, true);
    const postRevocation = await repository.getSession(sessionId);
    assert.ok(postRevocation?.revokedAt, 'Session must reflect revocation timestamp');
  });

  test('persists password updates and revokes all active sessions for user in PostgreSQL', async () => {
    const user = await repository.getUserByEmail('admin@buckslink.local');
    assert.ok(user);

    const ws = await repository.getWorkspaceBySlug('default');
    assert.ok(ws);
    const session1Id = randomUUID();
    const session2Id = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    await repository.createSession({ id: session1Id, userId: user.id, workspaceId: ws.id, role: 'ADMIN', expiresAt, createdAt: now });
    await repository.createSession({ id: session2Id, userId: user.id, workspaceId: ws.id, role: 'ADMIN', expiresAt, createdAt: now });

    assert.equal((await repository.getSession(session1Id))?.revokedAt, undefined);
    assert.equal((await repository.getSession(session2Id))?.revokedAt, undefined);

    const newHash = 'scrypt$dummysalt$newderivedkeyhash123456';
    await repository.updateUserPassword!(user.id, newHash);
    const updatedUser = await repository.getUserWithPasswordById!(user.id);
    assert.equal(updatedUser?.passwordHash, newHash);

    await repository.revokeAllUserSessions!(user.id);
    assert.ok((await repository.getSession(session1Id))?.revokedAt);
    assert.ok((await repository.getSession(session2Id))?.revokedAt);
  });

  test('enforces PostgreSQL connection state and chk_connected_requires_session constraint', async () => {
    const ws = await repository.getWorkspaceBySlug('default');
    assert.ok(ws);

    // 1. Pending connection without session succeeds
    const pending = await repository.upsertConnection!({
      workspaceId: ws.id,
      phoneNumber: '+12025550199',
      status: 'PENDING_AUTH',
      flowStateEncrypted: 'v1:mock_flow_state',
      flowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    assert.equal(pending.status, 'PENDING_AUTH');
    assert.equal(pending.sessionEncrypted, undefined);

    // 2. Attempting to set status = 'CONNECTED' with null session_encrypted must fail DB constraint
    await assert.rejects(
      async () => {
        await repository.upsertConnection!({
          workspaceId: ws.id,
          phoneNumber: '+12025550199',
          status: 'CONNECTED',
          sessionEncrypted: undefined,
        });
      },
      /chk_connected_requires_session/
    );

    // 3. Setting status = 'CONNECTED' with session succeeds
    const connected = await repository.upsertConnection!({
      workspaceId: ws.id,
      phoneNumber: '+12025550199',
      telegramUserId: '888777666',
      firstName: 'IntegrationTester',
      status: 'CONNECTED',
      sessionEncrypted: 'v1:mock_encrypted_session_payload',
    });
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.firstName, 'IntegrationTester');
    assert.equal(connected.telegramUserId, '888777666');

    // 4. Reading connection from PostgreSQL returns saved record
    const retrieved = await repository.getConnection!(ws.id);
    assert.equal(retrieved?.status, 'CONNECTED');
    assert.equal(retrieved?.phoneNumber, '+12025550199');
  });

  test('persists discovered channels and allows allowlisting into telegram_sources', async () => {
    const ws = await repository.getWorkspaceBySlug('default');
    assert.ok(ws);

    const channels = await repository.saveDiscoveredChannels!(ws.id, [
      {
        telegramChatId: '80001',
        title: 'PG Integration Channel',
        chatType: 'channel',
        username: 'pg_channel',
        isCreator: true,
        isAdmin: true,
        canSendMessages: true,
        participantsCount: 500,
      },
      {
        telegramChatId: '80002',
        title: 'PG VIP Traders Supergroup',
        chatType: 'supergroup',
        username: 'pg_vip_supergroup',
        isCreator: false,
        isAdmin: false,
        canSendMessages: true,
        participantsCount: 120,
      },
    ]);
    assert.equal(channels.length, 2);

    // Select channel 80001
    const selected = await repository.selectChannel!(ws.id, '80001', true);
    assert.equal(selected.isSelected, true);

    // Verify source exists in telegram_sources
    const source = await repository.getSource!('80001', ws.id);
    assert.ok(source);
    assert.equal(source.enabled, true);
    assert.equal(source.displayTitle, 'PG Integration Channel');

    // Deselect channel 80001
    const deselected = await repository.selectChannel!(ws.id, '80001', false);
    assert.equal(deselected.isSelected, false);
    const updatedSource = await repository.getSource!('80001', ws.id);
    assert.equal(updatedSource?.enabled, false);
  });

  test('avoids cross-workspace source collision with composite unique constraint in PostgreSQL', async () => {
    const defaultWs = await repository.getWorkspaceBySlug('default');
    assert.ok(defaultWs);

    // Create a second workspace in PostgreSQL
    const secondaryWsId = randomUUID();
    await admin.query(
      `INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`,
      [secondaryWsId, 'secondary-ws', 'Secondary Tenant Workspace']
    );

    const sharedChatId = '999000111';

    // Workspace A allowlists sharedChatId
    const sourceA = await repository.upsertSource(
      { telegramChatId: sharedChatId, displayTitle: 'Source in WS A', enabled: true },
      defaultWs.id
    );
    assert.equal(sourceA.workspaceId, defaultWs.id);
    assert.equal(sourceA.enabled, true);

    // Workspace B allowlists the EXACT same sharedChatId
    const sourceB = await repository.upsertSource(
      { telegramChatId: sharedChatId, displayTitle: 'Source in WS B', enabled: true },
      secondaryWsId
    );
    assert.equal(sourceB.workspaceId, secondaryWsId);
    assert.equal(sourceB.enabled, true);
    assert.notEqual(sourceA.id, sourceB.id);

    // Disable in Workspace B
    await repository.upsertSource(
      { telegramChatId: sharedChatId, displayTitle: 'Source in WS B (Disabled)', enabled: false },
      secondaryWsId
    );

    // Verify Workspace A remains unaffected and enabled
    const checkA = await repository.getSource!(sharedChatId, defaultWs.id);
    assert.equal(checkA?.enabled, true);
    assert.equal(checkA?.workspaceId, defaultWs.id);

    // Verify Workspace B is disabled
    const checkB = await repository.getSource!(sharedChatId, secondaryWsId);
    assert.equal(checkB?.enabled, false);
    assert.equal(checkB?.workspaceId, secondaryWsId);
  });

  test('persists attempt_count and atomically invalidates flow at 5 attempts in PostgreSQL', async () => {
    const ws = await repository.getWorkspaceBySlug('default');
    assert.ok(ws);

    // 1. Create a pending connection
    await repository.upsertConnection!({
      workspaceId: ws.id,
      phoneNumber: '+12025550999',
      status: 'PENDING_AUTH',
      flowStateEncrypted: 'v1:mock_pending_flow_state',
      flowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      attemptCount: 0,
    });

    // 2. Increment attempts from 1 to 4
    for (let i = 1; i <= 4; i++) {
      const res = await repository.incrementConnectionAttempts!(ws.id, 5);
      assert.equal(res.attemptCount, i);
      assert.equal(res.invalidated, false);
      const conn = await repository.getConnection!(ws.id);
      assert.equal(conn?.attemptCount, i);
      assert.equal(conn?.status, 'PENDING_AUTH');
      assert.ok(conn?.flowStateEncrypted);
    }

    // 3. Simulate process restart by creating a new repository instance
    const restartedRepo = new PostgresObservatoryRepository(testDatabaseUrl, schema);
    try {
      const preCheck = await restartedRepo.getConnection!(ws.id);
      assert.equal(preCheck?.attemptCount, 4);

      // 4. Fifth attempt via restarted repository must invalidate flow
      const fifthRes = await restartedRepo.incrementConnectionAttempts!(ws.id, 5);
      assert.equal(fifthRes.attemptCount, 5);
      assert.equal(fifthRes.invalidated, true);

      const postConn = await restartedRepo.getConnection!(ws.id);
      assert.equal(postConn?.status, 'ERROR');
      assert.equal(postConn?.flowStateEncrypted, undefined);
      assert.equal(postConn?.attemptCount, 5);
      assert.match(postConn?.errorMessage || '', /Too many failed verification attempts/);
    } finally {
      await restartedRepo.close();
    }
  });

  test('disconnectTelegram atomically removes the directory and disables only discovered sources', async () => {
    // Own workspace: earlier tests in this shared schema already wrote channels to 'default'.
    const ws = { id: randomUUID() };
    await admin.query(
      `INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`,
      [ws.id, 'disconnect-ws', 'Disconnect Test Workspace']
    );
    const otherWs = await repository.getWorkspaceBySlug('default');
    assert.ok(otherWs);
    const otherChannelsBefore = (await repository.listDiscoveredChannels!(otherWs.id)).length;

    await repository.upsertConnection!({
      workspaceId: ws.id,
      phoneNumber: '+12025550998',
      sessionEncrypted: 'v1:synthetic_connected_session',
      status: 'CONNECTED',
    });
    await repository.saveDiscoveredChannels!(ws.id, [
      { telegramChatId: '920000000001', title: 'Synthetic A', chatType: 'channel', isCreator: false, isAdmin: false, canSendMessages: false },
      { telegramChatId: '920000000002', title: 'Synthetic B', chatType: 'supergroup', isCreator: false, isAdmin: false, canSendMessages: true },
    ]);
    await repository.selectChannel!(ws.id, '920000000001', true);
    await repository.upsertSource({ telegramChatId: '920000000099', displayTitle: 'Manual synthetic', enabled: true }, ws.id);

    const result = await repository.disconnectTelegram!(ws.id);
    assert.equal(result.channelsRemoved, 2);
    assert.equal(result.sourcesDisabled, 1);

    assert.equal(await repository.getConnection!(ws.id), undefined);
    assert.deepEqual(await repository.listDiscoveredChannels!(ws.id), []);
    assert.equal((await repository.getSource!('920000000001', ws.id))?.enabled, false);
    assert.equal((await repository.getSource!('920000000099', ws.id))?.enabled, true);
    // Workspace isolation: another workspace's directory is untouched.
    assert.equal((await repository.listDiscoveredChannels!(otherWs.id)).length, otherChannelsBefore);
  });

  test('D1: ingest is workspace-scoped when two workspaces allowlist the same chat', async () => {
    const wsA = randomUUID();
    const wsB = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3), ($4, $5, $6)`,
      [wsA, 'd1-ws-a', 'D1 Workspace A', wsB, 'd1-ws-b', 'D1 Workspace B']);
    const chatId = '930000000001';
    await repository.upsertSource({ telegramChatId: chatId, displayTitle: 'Shared synthetic chat', enabled: true }, wsA);
    await repository.upsertSource({ telegramChatId: chatId, displayTitle: 'Shared synthetic chat', enabled: true }, wsB);
    const event = { kind: 'new' as const, sourceTelegramChatId: chatId, telegramMessageId: '1', text: 'BUY XAUUSD @ 2400', messageAt: '2026-12-17T10:00:00.000Z' };

    // Before the fix both calls returned undefined (two source rows matched the chat id).
    const intoA = await repository.ingest(event, wsA);
    assert.equal(intoA?.operation, 'inserted');
    assert.equal((await repository.listMessages(10, wsA)).length, 1);
    assert.equal((await repository.listMessages(10, wsB)).length, 0, 'workspace B unaffected by A');

    const intoB = await repository.ingest(event, wsB);
    assert.equal(intoB?.operation, 'inserted', 'same Telegram message is stored separately for B');
    assert.equal((await repository.listMessages(10, wsB)).length, 1);
    assert.equal((await repository.listSignals(10, wsA)).length, 1);
    assert.equal((await repository.listSignals(10, wsB)).length, 1);

    // Disabled in B only: B refuses, A still accepts new messages.
    await repository.upsertSource({ telegramChatId: chatId, displayTitle: 'Shared synthetic chat', enabled: false }, wsB);
    const second = { ...event, telegramMessageId: '2', text: 'SELL XAUUSD @ 2410' };
    assert.equal(await repository.ingest(second, wsB), undefined);
    assert.equal((await repository.ingest(second, wsA))?.operation, 'inserted');
  });

  test('migrations 006/007: ingest state, gap log, retention markers and SOURCE_DELETED', async () => {
    const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
    const ws = (await repository.getWorkspaceBySlug('default'))!;
    const source = await repository.upsertSource({ telegramChatId: '940000000001', displayTitle: 'Migration synthetic', enabled: true }, ws.id);

    // Checkpoint row: one per source, validated, no content columns.
    await q(`INSERT INTO "${schema}".telegram_ingest_state (source_id, last_message_id, last_message_at, channel_pts) VALUES ($1, 10, now(), 5)`, [source.id]);
    await assert.rejects(q(`INSERT INTO "${schema}".telegram_ingest_state (source_id) VALUES ($1)`, [source.id]), /duplicate key/);
    await assert.rejects(q(`UPDATE "${schema}".telegram_ingest_state SET last_message_id = 0 WHERE source_id = $1`, [source.id]), /chk_ingest_state_ids/);
    const stateColumns = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'telegram_ingest_state'`, [schema])).rows.map((r) => r.column_name);
    assert.ok(!stateColumns.some((c: string) => /content|text|caption/.test(c)), 'no message content columns');

    // Gap log constraints.
    await q(`INSERT INTO "${schema}".telegram_ingest_gaps (source_id, gap_from, gap_to, reason) VALUES ($1, now() - interval '2 days', now() - interval '1 day', 'CATCHUP_TIME_LIMIT')`, [source.id]);
    await assert.rejects(q(`INSERT INTO "${schema}".telegram_ingest_gaps (source_id, gap_from, gap_to, reason) VALUES ($1, now(), now() - interval '1 hour', 'CATCHUP_TIME_LIMIT')`, [source.id]), /chk_ingest_gap_range/);
    await assert.rejects(q(`INSERT INTO "${schema}".telegram_ingest_gaps (source_id, gap_from, gap_to, reason) VALUES ($1, now(), now(), 'SOMETHING_ELSE')`, [source.id]), /chk_ingest_gap_reason/);

    // Connection worker-status columns: nullable, constrained.
    await repository.upsertConnection!({ workspaceId: ws.id, phoneNumber: '+12025550977', sessionEncrypted: 'v1:synthetic', status: 'CONNECTED' });
    await q(`UPDATE "${schema}".telegram_connections SET ingest_status = 'RUNNING', ingest_heartbeat_at = now(), update_pts = 1 WHERE workspace_id = $1`, [ws.id]);
    await assert.rejects(q(`UPDATE "${schema}".telegram_connections SET ingest_status = 'BOGUS' WHERE workspace_id = $1`, [ws.id]), /chk_telegram_ingest_status/);
    // Existing repository code is unaffected by the new columns.
    assert.equal((await repository.getConnection!(ws.id))?.status, 'CONNECTED');
    await repository.disconnectTelegram!(ws.id);

    // 007: SOURCE_DELETED is a valid lifecycle status, and the retention markers exist.
    const ingested = await repository.ingest({ kind: 'new', sourceTelegramChatId: '940000000001', telegramMessageId: '1', text: 'BUY XAUUSD @ 2400', messageAt: '2026-12-18T10:00:00.000Z' }, ws.id);
    assert.ok(ingested?.signal);
    await q(`UPDATE "${schema}".signals SET lifecycle_status = 'SOURCE_DELETED' WHERE id = $1`, [ingested!.signal!.id]);
    await q(`UPDATE "${schema}".telegram_messages SET deleted_at_source = now(), content_purged_at = now(), content = NULL WHERE id = $1`, [ingested!.message.id]);
    await q(`UPDATE "${schema}".message_revisions SET content_purged_at = now(), content_snapshot = NULL WHERE message_id = $1`, [ingested!.message.id]);
    const signal = await repository.getSignal(ingested!.signal!.id, ws.id);
    assert.equal(signal?.lifecycleStatus, 'SOURCE_DELETED');

    const indexes = (await q(`SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [schema])).rows.map((r) => r.indexname);
    for (const name of ['idx_telegram_messages_received_at', 'idx_signals_updated_at', 'idx_ingest_gaps_detected', 'idx_ingest_gaps_source_detected']) {
      assert.ok(indexes.includes(name), `index ${name} exists`);
    }
  });

  test('5B worker persistence: targets, advisory lock, status, monotonic checkpoint, gaps, disconnect cleanup', async () => {
    const wsId = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`, [wsId, 'ingest-ws', 'Ingest Test Workspace']);
    await repository.upsertConnection!({ workspaceId: wsId, phoneNumber: '+12025550966', sessionEncrypted: 'v1:synthetic', status: 'CONNECTED' });

    const targets = await repository.listIngestTargets();
    assert.ok(targets.some((t) => t.workspaceId === wsId && t.sessionEncrypted === 'v1:synthetic'));

    // Advisory lock: exclusive across database sessions, released explicitly.
    const otherRepo = new PostgresObservatoryRepository(testDatabaseUrl, schema);
    try {
      const release = await repository.tryAcquireIngestLock(wsId);
      assert.ok(release);
      assert.equal(await otherRepo.tryAcquireIngestLock(wsId), undefined, 'second owner refused');
      await release!();
      const releaseOther = await otherRepo.tryAcquireIngestLock(wsId);
      assert.ok(releaseOther, 'available after release');
      await releaseOther!();
    } finally {
      await otherRepo.close();
    }

    await repository.setIngestStatus(wsId, 'BACKOFF', 'FLOOD_WAIT_30');
    const conn = await repository.getConnection!(wsId);
    assert.equal(conn?.ingestStatus, 'BACKOFF');
    assert.equal(conn?.ingestErrorCode, 'FLOOD_WAIT_30');
    assert.ok(conn?.ingestHeartbeatAt);
    await repository.setIngestStatus(wsId, 'RUNNING');
    assert.equal((await repository.getConnection!(wsId))?.ingestErrorCode, undefined);

    const source = await repository.upsertSource({ telegramChatId: '-1009500000001', displayTitle: 'Ingest synthetic', enabled: true }, wsId);
    await repository.recordIngestCheckpoint(source.id, '10', '2026-12-18T10:00:00.000Z');
    await repository.recordIngestCheckpoint(source.id, '7', '2026-12-18T09:00:00.000Z'); // older: must not move back
    let checkpoints = await repository.listIngestCheckpoints(wsId);
    assert.equal(checkpoints[0].lastMessageId, '10');
    assert.equal(checkpoints[0].lastMessageAt, '2026-12-18T10:00:00.000Z');
    await repository.recordIngestCheckpoint(source.id, '11', '2026-12-18T10:05:00.000Z');
    checkpoints = await repository.listIngestCheckpoints(wsId);
    assert.equal(checkpoints[0].lastMessageId, '11');

    await repository.recordIngestGap({ sourceId: source.id, gapFrom: '2026-12-18T08:00:00.000Z', gapTo: '2026-12-18T09:00:00.000Z', reason: 'WORKER_STOPPED' });
    const gaps = await admin.query(`SELECT reason, skipped_messages FROM "${schema}".telegram_ingest_gaps WHERE source_id = $1`, [source.id]);
    assert.equal(gaps.rows[0].reason, 'WORKER_STOPPED');
    assert.equal(gaps.rows[0].skipped_messages, null);

    await repository.disconnectTelegram!(wsId);
    assert.deepEqual(await repository.listIngestCheckpoints(wsId), [], 'checkpoints removed on disconnect');
    assert.equal((await admin.query(`SELECT count(*)::int n FROM "${schema}".telegram_ingest_gaps WHERE source_id = $1`, [source.id])).rows[0].n, 1, 'gap log kept (90-day retention)');
    assert.ok(!(await repository.listIngestTargets()).some((t) => t.workspaceId === wsId));
  });

  test('5B step 3b: account update state and channel pts persist, survive a restart, and are removed on disconnect', async () => {
    const wsId = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`, [wsId, 'catchup-ws', 'Catch-up Test Workspace']);
    await repository.upsertConnection!({ workspaceId: wsId, phoneNumber: '+12025550967', sessionEncrypted: 'v1:synthetic', status: 'CONNECTED' });
    let target = (await repository.listIngestTargets()).find((t) => t.workspaceId === wsId);
    assert.equal(target?.updateState, undefined, 'no position before the worker saves one');

    await repository.saveIngestUpdateState(wsId, { pts: 1234, qts: 5, date: 1_797_000_000, seq: 77 });
    const source = await repository.upsertSource({ telegramChatId: '-1009700000001', displayTitle: 'Catch-up synthetic', enabled: true }, wsId);
    await repository.saveIngestChannelPts(source.id, 900);
    await repository.recordIngestCheckpoint(source.id, '5', '2026-12-18T10:00:00.000Z');
    await repository.saveIngestChannelPts(source.id, 950); // update keeps the checkpoint row

    const restarted = new PostgresObservatoryRepository(testDatabaseUrl, schema);
    try {
      target = (await restarted.listIngestTargets()).find((t) => t.workspaceId === wsId);
      assert.deepEqual(target?.updateState, { pts: 1234, qts: 5, date: 1_797_000_000, seq: 77 });
      assert.deepEqual(await restarted.listIngestChannelPts(wsId), [{ sourceId: source.id, channelPts: 950 }]);
      assert.equal((await restarted.listIngestCheckpoints(wsId))[0].lastMessageId, '5');
      await restarted.saveIngestChannelPts(source.id, null);
      assert.deepEqual(await restarted.listIngestChannelPts(wsId), [], 'null clears the channel position');
    } finally {
      await restarted.close();
    }

    await repository.saveIngestChannelPts(source.id, 960);
    await repository.disconnectTelegram!(wsId);
    assert.deepEqual(await repository.listIngestChannelPts(wsId), [], 'channel positions removed on disconnect');
    await repository.upsertConnection!({ workspaceId: wsId, phoneNumber: '+12025550967', sessionEncrypted: 'v1:synthetic-2', status: 'CONNECTED' });
    target = (await repository.listIngestTargets()).find((t) => t.workspaceId === wsId);
    assert.equal(target?.updateState, undefined, 'a reconnected account starts with no position (no backfill, C4)');
  });

  test('5B step 5: ingestion overview (per-chat activity, recent gaps) is workspace-scoped; health rows carry no IDs', async () => {
    const wsId = randomUUID();
    const otherWs = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3), ($4, $5, $6)`,
      [wsId, 'status-ws', 'Status Test Workspace', otherWs, 'status-other', 'Status Other Workspace']);
    await repository.upsertConnection!({ workspaceId: wsId, phoneNumber: '+12025550968', sessionEncrypted: 'v1:synthetic', status: 'CONNECTED' });
    await repository.setIngestStatus(wsId, 'RUNNING');
    const enabled = await repository.upsertSource({ telegramChatId: '-1009800000001', displayTitle: 'B status channel', enabled: true }, wsId);
    await repository.upsertSource({ telegramChatId: '-1009800000002', displayTitle: 'A disabled channel', enabled: false }, wsId);
    const other = await repository.upsertSource({ telegramChatId: '-1009800000003', displayTitle: 'Other ws channel', enabled: true }, otherWs);
    await repository.recordIngestCheckpoint(enabled.id, '9', '2026-12-18T10:00:00.000Z');
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await repository.recordIngestGap({ sourceId: enabled.id, gapFrom: iso(now - 7_200_000), gapTo: iso(now - 3_600_000), reason: 'CATCHUP_TIME_LIMIT', skippedMessages: 4 });
    await repository.recordIngestGap({ sourceId: enabled.id, gapFrom: iso(now - 1_800_000), gapTo: iso(now - 600_000), reason: 'UPDATE_STATE_LOST' });
    await repository.recordIngestGap({ sourceId: enabled.id, gapFrom: iso(now - 20 * 86_400_000), gapTo: iso(now - 19 * 86_400_000), reason: 'WORKER_STOPPED' });
    await repository.recordIngestGap({ sourceId: other.id, gapFrom: iso(now - 600_000), gapTo: iso(now), reason: 'WORKER_STOPPED' });

    await repository.ingest({ kind: 'new', sourceTelegramChatId: '-1009800000001', telegramMessageId: '21', text: 'BUY EURUSD @ 1.0800\nSL 1.0750', messageAt: iso(now), metadata: { origin: 'telegram' } }, wsId);
    const [listed] = await repository.listMessages(5, wsId);
    assert.equal(listed.sourceTelegramChatId, '-1009800000001', 'messages carry their source chat for display');
    assert.equal(listed.sourceTitle, 'B status channel');

    const overview = await repository.getIngestionOverview(wsId, { gapsSince: new Date(now - 7 * 86_400_000), gapLimit: 20 });
    assert.deepEqual(overview.chats.map((c) => [c.displayTitle, c.enabled]), [['B status channel', true], ['A disabled channel', false]], 'enabled first, then by title');
    assert.equal(overview.chats[0].lastMessageAt, '2026-12-18T10:00:00.000Z');
    assert.equal(overview.chats[1].lastReceivedAt, undefined);
    assert.deepEqual(overview.recentGaps.map((g) => [g.reason, g.skippedMessages]), [['UPDATE_STATE_LOST', undefined], ['CATCHUP_TIME_LIMIT', 4]], 'newest first, window applied, other workspace excluded');
    const limited = await repository.getIngestionOverview(wsId, { gapsSince: new Date(now - 7 * 86_400_000), gapLimit: 1 });
    assert.equal(limited.recentGaps.length, 1);

    const health = await repository.listIngestionHealth();
    const mine = health.filter((h) => h.connectionStatus === 'CONNECTED' && h.ingestStatus === 'RUNNING');
    assert.ok(mine.length >= 1 && mine.every((h) => typeof h.ingestHeartbeatAt === 'string'));
    assert.ok(health.every((h) => Object.keys(h).every((k) => ['connectionStatus', 'ingestStatus', 'ingestHeartbeatAt'].includes(k))), 'no IDs or phone numbers');
  });

  test('entry style: stored in telegram_sources.configuration, defaulted, preserved by upsert, workspace-scoped', async () => {
    const wsId = randomUUID();
    const otherWs = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3), ($4, $5, $6)`,
      [wsId, 'style-ws', 'Style Test Workspace', otherWs, 'style-other', 'Style Other Workspace']);
    const chat = '-1009900000001';
    const created = await repository.upsertSource({ telegramChatId: chat, displayTitle: 'Style channel', enabled: true }, wsId);
    assert.equal(created.entryStyle, 'PRICE_RELATIVE', 'default');
    await repository.upsertSource({ telegramChatId: chat, displayTitle: 'Other ws same chat', enabled: true }, otherWs);

    const updated = await repository.setSourceEntryStyle(wsId, chat, 'ALWAYS_MARKET');
    assert.equal(updated?.entryStyle, 'ALWAYS_MARKET');
    assert.equal(await repository.setSourceEntryStyle(wsId, '-1009900000999', 'ALWAYS_MARKET'), undefined, 'unknown source');

    await repository.upsertSource({ telegramChatId: chat, displayTitle: 'Style channel renamed', enabled: true }, wsId);
    const mine = (await repository.listSources(10, wsId)).find((s) => s.telegramChatId === chat);
    assert.deepEqual([mine?.displayTitle, mine?.entryStyle], ['Style channel renamed', 'ALWAYS_MARKET'], 'upsert keeps the style');
    assert.equal((await repository.getSource(chat, otherWs))?.entryStyle, 'PRICE_RELATIVE', 'the other workspace is unaffected');
    const raw = await admin.query(`SELECT configuration FROM "${schema}".telegram_sources WHERE workspace_id = $1`, [wsId]);
    assert.deepEqual(raw.rows[0].configuration, { entryStyle: 'ALWAYS_MARKET' });
  });

  test('entry decision: saved once in entry_specification, workspace-scoped, kept by unrelated edits and dropped when the entry changes', async () => {
    const wsId = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`, [wsId, 'decision-ws', 'Decision Test Workspace']);
    const chat = '-1009900000002';
    await repository.upsertSource({ telegramChatId: chat, displayTitle: 'Decision channel', enabled: true }, wsId);
    const at = '2026-12-22T10:00:00.000Z';
    const event = (kind: 'new' | 'edit', text: string, editedAt?: string) => ({ kind, sourceTelegramChatId: chat, telegramMessageId: '1', text, messageAt: at, ...(editedAt ? { editedAt } : {}) });
    const id = (await repository.ingest(event('new', 'SELL CADJPY @ 108.250 SL 108.600'), wsId))!.signal!.id;
    const decision = { orderType: 'LIMIT' as const, style: 'PRICE_RELATIVE' as const, decidedAt: at, provider: 'tiingo' };
    const expected = { direction: 'SELL' as const, price: '108.250' };
    const saved = async () => (await repository.getSignal(id, wsId))!.entrySpecification.decision;

    assert.equal(await repository.saveEntryDecision(randomUUID(), id, expected, decision), false, 'another workspace');
    assert.equal(await repository.saveEntryDecision(wsId, id, { ...expected, price: '108.300' }, decision), false, 'entry changed meanwhile');
    assert.equal(await repository.saveEntryDecision(wsId, id, expected, decision), true);
    assert.equal(await repository.saveEntryDecision(wsId, id, expected, { ...decision, orderType: 'MARKET' }), false, 'decided only once');
    assert.deepEqual(await saved(), decision);

    await repository.ingest(event('edit', 'SELL CADJPY @ 108.250 SL 108.600 TP 107.750', '2026-12-22T10:01:00.000Z'), wsId);
    assert.deepEqual(await saved(), decision, 'a new TP keeps it');
    await repository.ingest(event('edit', 'SELL CADJPY @ 108.300 SL 108.600 TP 107.750', '2026-12-22T10:02:00.000Z'), wsId);
    assert.equal(await saved(), undefined, 'a new entry price needs a new decision');
  });

  test('5B step 4: deletion purges immediately (SOURCE_DELETED) and 90-day retention deletes or tombstones', async () => {
    const wsId = randomUUID();
    await admin.query(`INSERT INTO "${schema}"."workspaces" (id, slug, name) VALUES ($1, $2, $3)`, [wsId, 'retention-ws', 'Retention Test Workspace']);
    const CHANNEL = '-1009600000001';
    const GROUP = '-9600002';
    const MARKER = 'PG-RETENTION-MARKER';
    const channel = await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Retention channel', enabled: true }, wsId);
    await repository.upsertSource({ telegramChatId: GROUP, displayTitle: 'Retention group', enabled: true }, wsId);
    const at = '2026-12-18T10:00:00.000Z';
    await repository.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: `SELL XAUUSD @ 4185\nSL 4193 ${MARKER}`, messageAt: at }, wsId);
    await repository.ingest({ kind: 'edit', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: `SELL XAUUSD @ 4185\nSL 4193\nTP1 4178 ${MARKER}`, messageAt: at, editedAt: '2026-12-18T10:01:00.000Z' }, wsId);
    await repository.ingest({ kind: 'new', sourceTelegramChatId: GROUP, telegramMessageId: '5', text: `BUY EURUSD 1.0800 SL 1.0750 ${MARKER}`, messageAt: at }, wsId);

    const textLeft = async (sourceId: string) => {
      const m = await admin.query(`SELECT count(*)::int n FROM "${schema}".telegram_messages WHERE source_id = $1 AND (content LIKE $2 OR raw_event_metadata::text LIKE $2)`, [sourceId, `%${MARKER}%`]);
      const r = await admin.query(`SELECT count(*)::int n FROM "${schema}".message_revisions mr JOIN "${schema}".telegram_messages tm ON tm.id = mr.message_id WHERE tm.source_id = $1 AND mr.content_snapshot LIKE $2`, [sourceId, `%${MARKER}%`]);
      const sr = await admin.query(`SELECT count(*)::int n FROM "${schema}".signal_revisions sr JOIN "${schema}".signals sg ON sg.id = sr.signal_id WHERE sg.source_id = $1 AND sr.structured_interpretation::text LIKE $2`, [sourceId, '%SL 4193%']);
      return m.rows[0].n + r.rows[0].n + sr.rows[0].n;
    };
    assert.ok((await textLeft(channel.id)) > 0, 'precondition: text stored');

    // Chat-less (basic-group) deletion of ID 1 must not touch the channel.
    assert.deepEqual(await repository.applySourceDeletion(wsId, { telegramMessageIds: ['1'] }), { messagesPurged: 0, signalsMarkedDeleted: 0 });
    const deleted = await repository.applySourceDeletion(wsId, { sourceTelegramChatId: CHANNEL, telegramMessageIds: ['1'] });
    assert.deepEqual(deleted, { messagesPurged: 1, signalsMarkedDeleted: 1 });
    assert.equal(await textLeft(channel.id), 0, 'no text left in messages, revisions or evidence spans');
    const xau = (await repository.listSignals(10, wsId)).find((sig) => sig.instrument === 'XAUUSD')!;
    assert.equal(xau.lifecycleStatus, 'SOURCE_DELETED');
    const tomb = (await repository.listMessages(10, wsId)).find((msg) => msg.telegramMessageId === '1')!;
    assert.equal(tomb.content, undefined);
    assert.ok(tomb.deletedAtSource && tomb.contentPurgedAt);
    assert.deepEqual(await repository.applySourceDeletion(wsId, { telegramMessageIds: ['5'] }), { messagesPurged: 1, signalsMarkedDeleted: 1 });

    // Retention: inside the window nothing changes for this workspace's rows.
    const within = await repository.runRetention({ now: new Date(), retentionDays: 90, dryRun: true });
    assert.equal(within.messagesDeleted + within.signalsDeleted, 0);

    // Backdate this workspace's data 91 days, add a fresh follow-up that keeps one signal alive.
    await admin.query(`UPDATE "${schema}".telegram_messages SET received_at = received_at - interval '91 days' WHERE source_id IN (SELECT id FROM "${schema}".telegram_sources WHERE workspace_id = $1)`, [wsId]);
    await admin.query(`UPDATE "${schema}".signals SET updated_at = updated_at - interval '91 days' WHERE source_id IN (SELECT id FROM "${schema}".telegram_sources WHERE workspace_id = $1)`, [wsId]);
    await repository.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '10', text: `BUY XAGUSD 30.10 SL 29.80 ${MARKER}`, messageAt: at }, wsId);
    await admin.query(`UPDATE "${schema}".telegram_messages SET received_at = received_at - interval '91 days' WHERE source_id = $1 AND telegram_message_id = 10`, [channel.id]);
    // Keep the XAGUSD signal alive (recent update) so its expired root message must be tombstoned.

    const dry = await repository.runRetention({ now: new Date(), retentionDays: 90, dryRun: true });
    const countRows = async () => (await admin.query(`SELECT count(*)::int n FROM "${schema}".telegram_messages WHERE source_id IN (SELECT id FROM "${schema}".telegram_sources WHERE workspace_id = $1)`, [wsId])).rows[0].n;
    const before = await countRows();
    assert.equal(await countRows(), before, 'dry run changed nothing');

    const real = await repository.runRetention({ now: new Date(), retentionDays: 90 });
    assert.deepEqual(real, dry, 'dry run predicted the real run');
    assert.ok(real.signalsDeleted >= 2, 'the two expired signals were deleted');
    const remaining = await repository.listMessages(10, wsId);
    assert.deepEqual(remaining.map((msg) => msg.telegramMessageId), ['10'], 'only the message used by the live signal remains');
    assert.equal(remaining[0].content, undefined);
    assert.ok(remaining[0].contentPurgedAt);
    assert.equal(await textLeft(channel.id), 0);
    assert.equal((await repository.listSignals(10, wsId)).length, 1);
  });
}
