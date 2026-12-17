import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { MockTelegramClientAdapter } from '../services/telegram-listener/src/telegram-client-adapter.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { createObservatoryApi, maskPhoneNumber } from '../services/api/src/server.js';
import { InMemoryRateLimiter, signToken } from '../services/api/src/auth.js';

// Synthetic values only; the mock adapter accepts code 12345.
const TEST_SECRET = 'buckslink-test-secret-at-least-32-characters-long';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const PHONE = '+12025550100';
type Role = 'ADMIN' | 'OPERATOR' | 'VIEWER';

interface Harness {
  repository: FixtureObservatoryRepository;
  adapter: MockTelegramClientAdapter;
  token: (role?: Role) => Promise<string>;
  get: (path: string, bearer: string) => Promise<{ status: number; data: Record<string, unknown> }>;
  post: (path: string, bearer: string, body?: unknown, method?: 'POST' | 'PUT') => Promise<{ status: number; data: Record<string, unknown> }>;
  connect: (admin: string) => Promise<void>;
}

async function withApi(run: (h: Harness) => Promise<void>): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  const adapter = new MockTelegramClientAdapter();
  const server = createObservatoryApi(
    { NODE_ENV: 'test', AUTH_SECRET: TEST_SECRET, AUTH_ENFORCED: true, TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY },
    repository,
    new InMemoryRateLimiter(),
    adapter,
    new TelegramSessionCrypto(TEST_KEY),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const token = async (role: Role = 'ADMIN'): Promise<string> => {
    const sessionId = `sess-${Math.random().toString(36).slice(2)}`;
    const now = Date.now();
    const expiresAt = now + 3_600_000;
    // Membership is re-checked per request (audit S4).
    await repository.addWorkspaceMember(WORKSPACE, `synthetic-${role}`, role);
    await repository.createSession({
      id: sessionId, userId: `synthetic-${role}`, workspaceId: WORKSPACE, role,
      expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date(now).toISOString(),
    });
    return signToken({ sessionId, userId: `synthetic-${role}`, workspaceId: WORKSPACE, role, issuedAt: now, expiresAt }, TEST_SECRET);
  };
  const get: Harness['get'] = async (path, bearer) => {
    const res = await fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${bearer}` } });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  const post: Harness['post'] = async (path, bearer, body, method = 'POST') => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  const connect = async (admin: string): Promise<void> => {
    assert.equal((await post('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE })).status, 200);
    assert.equal((await post('/api/telegram/auth/sign-in', admin, { code: '12345' })).data.status, 'CONNECTED');
  };

  try {
    await run({ repository, adapter, token, get, post, connect });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('5A defect 1: send-code is refused while an account is connected; the session is untouched', async () => {
  await withApi(async ({ repository, token, post, connect }) => {
    const admin = await token();
    await connect(admin);
    const before = await repository.getConnection(WORKSPACE);
    assert.ok(before?.sessionEncrypted);

    const again = await post('/api/telegram/auth/send-code', admin, { phoneNumber: '+12025550199' });
    assert.equal(again.status, 409);
    assert.equal(again.data.code, 'ALREADY_CONNECTED');

    const after = await repository.getConnection(WORKSPACE);
    assert.equal(after?.status, 'CONNECTED');
    assert.equal(after?.sessionEncrypted, before?.sessionEncrypted);
    assert.equal(after?.phoneNumber, PHONE);
  });
});

test('5A defect 2: disconnect clears the channel directory and disables only its sources', async () => {
  await withApi(async ({ repository, token, get, post, connect }) => {
    const admin = await token();
    await connect(admin);
    assert.equal((await post('/api/telegram/channels/sync', admin)).status, 200);
    assert.equal((await post('/api/telegram/channels/select', admin, { telegramChatId: '10001', selected: true })).status, 200);
    assert.equal((await post('/api/telegram/channels/select', admin, { telegramChatId: '30003', selected: true })).status, 200);
    // A manually configured source that is not in the discovered directory.
    assert.equal((await post('/api/sources', admin, { telegramChatId: '55555', displayTitle: 'Manual synthetic source', enabled: true }, 'PUT')).status, 200);

    const res = await post('/api/telegram/connection/disconnect', admin);
    assert.equal(res.status, 200);
    assert.equal(res.data.channelsRemoved, 3);
    assert.equal(res.data.sourcesDisabled, 2);

    assert.equal(await repository.getConnection(WORKSPACE), undefined);
    const directory = await get('/api/telegram/channels', admin);
    assert.deepEqual(directory.data.channels, []);
    assert.equal((await repository.getSource('10001', WORKSPACE))?.enabled, false);
    assert.equal((await repository.getSource('30003', WORKSPACE))?.enabled, false);
    // Kept, not deleted (messages/signals reference sources); unrelated source unaffected.
    assert.ok(await repository.getSource('10001', WORKSPACE));
    assert.equal((await repository.getSource('55555', WORKSPACE))?.enabled, true);
  });
});

test('5A defect 3: phone number is masked for VIEWER and OPERATOR, full for ADMIN', async () => {
  await withApi(async ({ token, get, connect }) => {
    const admin = await token('ADMIN');
    await connect(admin);

    const asAdmin = await get('/api/telegram/connection', admin);
    assert.equal(asAdmin.data.phoneNumber, PHONE);
    assert.equal(asAdmin.data.phoneNumberMasked, false);

    for (const role of ['VIEWER', 'OPERATOR'] as const) {
      const res = await get('/api/telegram/connection', await token(role));
      assert.equal(res.status, 200);
      assert.equal(res.data.phoneNumber, '+*******0100');
      assert.equal(res.data.phoneNumberMasked, true);
      assert.ok(!JSON.stringify(res.data).includes('2025550100'));
    }
  });
});

test('5A defect 3: maskPhoneNumber keeps only the last four digits', () => {
  assert.equal(maskPhoneNumber('+447700900123'), '+********0123');
  assert.equal(maskPhoneNumber('+1234'), '****');
  assert.equal(maskPhoneNumber(undefined), undefined);
});

test('5A defect 4: sync reports truncation instead of silently dropping chats', async () => {
  await withApi(async ({ adapter, token, post, connect }) => {
    const admin = await token();
    await connect(admin);
    adapter.mockTruncated = true;
    const sync = await post('/api/telegram/channels/sync', admin);
    assert.equal(sync.status, 200);
    assert.equal(sync.data.truncated, true);
    assert.equal(sync.data.syncedCount, 3);
  });
});
