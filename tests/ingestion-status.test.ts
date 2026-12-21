/**
 * Milestone 5B step 5: ingestion status in /health and GET /api/telegram/ingestion.
 * Synthetic data only: no real Telegram session, account, chat or message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { MockTelegramClientAdapter } from '../services/telegram-listener/src/telegram-client-adapter.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { InMemoryRateLimiter, signToken } from '../services/api/src/auth.js';
import {
  INGEST_HEARTBEAT_STALE_MS,
  deriveIngestionState,
  worstIngestionState,
  type IngestionStatusResponse,
} from '../packages/contracts/src/telegram-ingestion.js';

const TEST_SECRET = 'buckslink-test-secret-at-least-32-characters-long';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const OTHER_WORKSPACE = '00000000-0000-0000-0000-000000000099';
const CHANNEL = '-1009990000001';
const MARKER = 'INGEST-STATUS-MARKER';

// ------------------------------ pure derivation ------------------------------

test('deriveIngestionState: maps connection, worker status and heartbeat age', () => {
  const now = Date.parse('2026-12-18T12:00:00.000Z');
  const fresh = new Date(now - 5_000).toISOString();
  const old = new Date(now - INGEST_HEARTBEAT_STALE_MS - 1).toISOString();
  const d = (connectionStatus: string | undefined, ingestStatus?: string, heartbeatAt?: string) => deriveIngestionState({ connectionStatus, ingestStatus, heartbeatAt, nowMs: now });

  assert.equal(d(undefined), 'not-connected');
  assert.equal(d('PENDING_AUTH', 'RUNNING', fresh), 'not-connected');
  assert.equal(d('CONNECTED'), 'not-listening', 'worker never ran');
  assert.equal(d('CONNECTED', 'STOPPED', old), 'not-listening');
  assert.equal(d('CONNECTED', 'RUNNING', fresh), 'listening');
  assert.equal(d('CONNECTED', 'CATCHING_UP', fresh), 'catching-up');
  assert.equal(d('CONNECTED', 'BACKOFF', fresh), 'backoff');
  assert.equal(d('CONNECTED', 'STARTING', fresh), 'starting');
  assert.equal(d('CONNECTED', 'RUNNING', old), 'stale', 'crashed worker: heartbeat stopped');
  assert.equal(d('CONNECTED', 'RUNNING', undefined), 'stale');
  assert.equal(d('CONNECTED', 'ERROR', old), 'error', 'a fatal error stays visible after the worker exits');
});

test('worstIngestionState: the most severe state wins; nothing connected is not-connected', () => {
  assert.equal(worstIngestionState([]), 'not-connected');
  assert.equal(worstIngestionState(['not-connected', 'listening']), 'listening');
  assert.equal(worstIngestionState(['listening', 'backoff', 'catching-up']), 'backoff');
  assert.equal(worstIngestionState(['listening', 'error', 'stale']), 'error');
});

// ------------------------------ API ------------------------------

async function withApi(run: (ctx: { repository: FixtureObservatoryRepository; baseUrl: string; token: (role: 'ADMIN' | 'VIEWER', workspaceId?: string) => Promise<string> }) => Promise<void>, ingestionEnabled = false): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  const server = createObservatoryApi(
    { NODE_ENV: 'test', AUTH_SECRET: TEST_SECRET, AUTH_ENFORCED: true, TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY, TELEGRAM_INGESTION_ENABLED: ingestionEnabled },
    repository,
    new InMemoryRateLimiter(),
    new MockTelegramClientAdapter(),
    new TelegramSessionCrypto(TEST_KEY),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = async (role: 'ADMIN' | 'VIEWER', workspaceId = WORKSPACE): Promise<string> => {
    const sessionId = `sess-${Math.random().toString(36).slice(2)}`;
    const userId = `synthetic-${role}-${workspaceId.slice(-2)}`;
    const now = Date.now();
    const expiresAt = now + 3_600_000;
    await repository.addWorkspaceMember(workspaceId, userId, role);
    await repository.createSession({ id: sessionId, userId, workspaceId, role, expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date(now).toISOString() });
    return signToken({ sessionId, userId, workspaceId, role, issuedAt: now, expiresAt }, TEST_SECRET);
  };
  try {
    await run({ repository, baseUrl, token });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const getJson = async (url: string, bearer?: string) => {
  const res = await fetch(url, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {});
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
};

test('/health reports the real ingestion state as one word, with no workspace detail', async () => {
  await withApi(async ({ repository, baseUrl }) => {
    let health = await getJson(`${baseUrl}/health`);
    assert.equal(health.data.telegram, 'not-connected');

    await repository.upsertConnection({ workspaceId: WORKSPACE, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: 'v1:synthetic' });
    health = await getJson(`${baseUrl}/health`);
    assert.equal(health.data.telegram, 'not-listening');

    await repository.setIngestStatus(WORKSPACE, 'RUNNING');
    health = await getJson(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.telegram, 'listening');

    await repository.setIngestStatus(WORKSPACE, 'ERROR', 'AUTH_KEY_UNREGISTERED');
    health = await getJson(`${baseUrl}/health`);
    assert.equal(health.data.telegram, 'error');
    assert.deepEqual(Object.keys(health.data).sort(), ['mode', 'status', 'storage', 'telegram'], 'no IDs, counts or error codes in the public endpoint');
  });
});

test('GET /api/telegram/ingestion: state, per-chat activity and recent gaps for the caller\'s workspace only', async () => {
  await withApi(async ({ repository, baseUrl, token }) => {
    assert.equal((await getJson(`${baseUrl}/api/telegram/ingestion`)).status, 401, 'requires a session');

    await repository.upsertConnection({ workspaceId: WORKSPACE, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: 'v1:synthetic' });
    const source = await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WORKSPACE);
    await repository.upsertSource({ telegramChatId: '-1009990000002', displayTitle: 'Disabled channel', enabled: false }, WORKSPACE);
    await repository.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: `SELL XAUUSD @ 4185\nSL 4193 ${MARKER}`, messageAt: new Date().toISOString() }, WORKSPACE);
    await repository.recordIngestCheckpoint(source.id, '1', '2026-12-18T10:00:00.000Z');
    await repository.setIngestStatus(WORKSPACE, 'BACKOFF', 'FLOOD_WAIT_30');
    const now = Date.now();
    await repository.recordIngestGap({ sourceId: source.id, gapFrom: new Date(now - 3 * 3_600_000).toISOString(), gapTo: new Date(now - 2 * 3_600_000).toISOString(), reason: 'CATCHUP_COUNT_LIMIT', skippedMessages: 12 });
    await repository.recordIngestGap({ sourceId: source.id, gapFrom: new Date(now - 10 * 86_400_000).toISOString(), gapTo: new Date(now - 9 * 86_400_000).toISOString(), reason: 'WORKER_STOPPED' }); // older than 7 days

    // Another workspace's data must never appear.
    await repository.upsertConnection({ workspaceId: OTHER_WORKSPACE, phoneNumber: '+12025550199', status: 'CONNECTED', sessionEncrypted: 'v1:other' });
    const otherSource = await repository.upsertSource({ telegramChatId: '-1008880000001', displayTitle: 'Other workspace chat', enabled: true }, OTHER_WORKSPACE);
    await repository.recordIngestGap({ sourceId: otherSource.id, gapFrom: new Date(now - 3_600_000).toISOString(), gapTo: new Date(now).toISOString(), reason: 'UPDATE_STATE_LOST' });

    const viewer = await token('VIEWER');
    const res = await getJson(`${baseUrl}/api/telegram/ingestion`, viewer);
    assert.equal(res.status, 200);
    const body = res.data as unknown as IngestionStatusResponse;
    assert.equal(body.state, 'backoff');
    assert.equal(body.ingestStatus, 'BACKOFF');
    assert.equal(body.errorCode, 'FLOOD_WAIT_30');
    assert.ok(body.heartbeatAt);
    assert.equal(body.ingestionEnabled, false);
    assert.equal(body.staleAfterSeconds, 60);
    assert.deepEqual(body.chats.map((c) => [c.displayTitle, c.enabled]), [['Synthetic channel', true], ['Disabled channel', false]]);
    assert.equal(body.chats[0].lastMessageAt, '2026-12-18T10:00:00.000Z');
    assert.ok(body.chats[0].lastReceivedAt);
    assert.deepEqual(body.recentGaps.map((g) => [g.displayTitle, g.reason, g.skippedMessages]), [['Synthetic channel', 'CATCHUP_COUNT_LIMIT', 12]]);

    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes(MARKER), 'no message content');
    assert.ok(!serialized.includes('Other workspace chat') && !serialized.includes('-1008880000001'), 'workspace-scoped');
    assert.ok(!serialized.includes('v1:synthetic') && !serialized.includes('+12025550100'), 'no session or phone number');
  }, false);
});

test('GET /api/telegram/ingestion: without a connected account the state is not-connected and no worker fields leak', async () => {
  await withApi(async ({ repository, baseUrl, token }) => {
    await repository.upsertConnection({ workspaceId: WORKSPACE, phoneNumber: '+12025550100', status: 'PENDING_AUTH' });
    await repository.setIngestStatus(WORKSPACE, 'ERROR', 'AUTH_KEY_UNREGISTERED');
    const body = (await getJson(`${baseUrl}/api/telegram/ingestion`, await token('VIEWER'))).data as unknown as IngestionStatusResponse;
    assert.equal(body.state, 'not-connected');
    assert.equal(body.errorCode, undefined);
    assert.equal(body.ingestStatus, undefined);
    assert.equal(body.ingestionEnabled, true);
    assert.deepEqual(body.recentGaps, []);
  }, true);
});

test('listMessages carries the source chat ID and title, so live messages are labelled with their real chat', async () => {
  const repository = new FixtureObservatoryRepository();
  await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WORKSPACE);
  await repository.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '7', text: 'BUY EURUSD @ 1.0800\nSL 1.0750', messageAt: new Date().toISOString(), metadata: { origin: 'telegram' } }, WORKSPACE);
  const [message] = await repository.listMessages(5, WORKSPACE);
  assert.equal(message.sourceTelegramChatId, CHANNEL);
  assert.equal(message.sourceTitle, 'Synthetic channel');
  assert.equal(message.metadata.sourceTelegramChatId, undefined, 'live messages keep minimal metadata; the label comes from the source');
});
