import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { MockTelegramClientAdapter, type SignInResult } from '../services/telegram-listener/src/telegram-client-adapter.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { InMemoryRateLimiter, signToken } from '../services/api/src/auth.js';
import { toClientTelegramError } from '../services/api/src/telegram-errors.js';

// Synthetic values only.
const TEST_SECRET = 'buckslink-test-secret-at-least-32-characters-long';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const PHONE = '+12025550100';
const SECRET_MARKER = 'INTERNAL-DETAIL-db-host-10.0.0.5';
type Role = 'ADMIN' | 'OPERATOR' | 'VIEWER';

/** Waits until a held signIn is inside the adapter and returns its release function. */
async function heldSignIn(adapter: SlowSignInAdapter): Promise<() => void> {
  while (!adapter.release) await delay(5);
  const release = adapter.release;
  adapter.release = undefined;
  return release;
}

/** Mock whose signIn can be held open to create concurrent requests. */
class SlowSignInAdapter extends MockTelegramClientAdapter {
  release?: () => void;
  async signIn(params: Parameters<MockTelegramClientAdapter['signIn']>[0]): Promise<SignInResult> {
    await new Promise<void>((resolve) => { this.release = resolve; });
    return super.signIn(params);
  }
}

async function withApi(
  adapter: MockTelegramClientAdapter,
  run: (h: {
    repository: FixtureObservatoryRepository;
    token: (role?: Role, userId?: string, member?: boolean) => Promise<string>;
    call: (method: string, path: string, bearer: string, body?: unknown) => Promise<{ status: number; data: Record<string, unknown>; raw: string }>;
  }) => Promise<void>,
): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  const server = createObservatoryApi(
    { NODE_ENV: 'test', AUTH_SECRET: TEST_SECRET, AUTH_ENFORCED: true, TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY },
    repository, new InMemoryRateLimiter(), adapter, new TelegramSessionCrypto(TEST_KEY),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const token = async (role: Role = 'ADMIN', userId = `synthetic-${role}`, member = true): Promise<string> => {
    if (member) await repository.addWorkspaceMember(WORKSPACE, userId, role);
    const sessionId = `sess-${Math.random().toString(36).slice(2)}`;
    const now = Date.now();
    const expiresAt = now + 3_600_000;
    await repository.createSession({ id: sessionId, userId, workspaceId: WORKSPACE, role, expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date(now).toISOString() });
    return signToken({ sessionId, userId, workspaceId: WORKSPACE, role, issuedAt: now, expiresAt }, TEST_SECRET);
  };
  const call = async (method: string, path: string, bearer: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await res.text();
    return { status: res.status, data: JSON.parse(raw) as Record<string, unknown>, raw };
  };
  try {
    await run({ repository, token, call });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Captures console.error output to prove internal text is not logged either. */
async function captureErrors(run: () => Promise<void>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await run(); } finally { console.error = original; }
  return lines.join('\n');
}

// ---------------- S4 ----------------

test('S4: a demoted member loses ADMIN rights immediately, without waiting for token expiry', async () => {
  await withApi(new MockTelegramClientAdapter(), async ({ repository, token, call }) => {
    const admin = await token('ADMIN', 'synthetic-demoted');
    assert.equal((await call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE })).status, 200);

    await repository.addWorkspaceMember(WORKSPACE, 'synthetic-demoted', 'VIEWER');

    const blocked = await call('POST', '/api/telegram/auth/cancel', admin);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.currentRole, 'VIEWER');
    const me = await call('GET', '/api/telegram/connection', admin);
    assert.equal(me.status, 200);
    assert.equal(me.data.phoneNumberMasked, true, 'viewer view applies immediately');
  });
});

test('S4: a token for a user who is not (or no longer) a member is rejected', async () => {
  await withApi(new MockTelegramClientAdapter(), async ({ token, call }) => {
    const orphan = await token('ADMIN', 'synthetic-not-a-member', false);
    const res = await call('GET', '/api/telegram/connection', orphan);
    assert.equal(res.status, 401);
    assert.equal(res.data.code, 'MEMBERSHIP_REVOKED');
  });
});

// ---------------- S5 ----------------

test('S5: unknown adapter errors return a generic message; internal text is neither returned nor logged', async () => {
  const adapter = new MockTelegramClientAdapter();
  await withApi(adapter, async ({ token, call }) => {
    const admin = await token();
    adapter.nextError = new Error(`connect ECONNREFUSED ${SECRET_MARKER}`);
    let res!: Awaited<ReturnType<typeof call>>;
    const logged = await captureErrors(async () => {
      res = await call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE });
    });
    assert.equal(res.status, 502);
    assert.equal(res.data.code, 'TELEGRAM_ERROR');
    assert.ok(!res.raw.includes(SECRET_MARKER));
    assert.ok(!logged.includes(SECRET_MARKER));
    assert.ok(logged.includes('send-code'));
  });
});

test('S5: known Telegram errors map to stable codes and safe messages', async () => {
  const adapter = new MockTelegramClientAdapter();
  await withApi(adapter, async ({ token, call }) => {
    const admin = await token();
    adapter.nextError = new Error(`PHONE_NUMBER_INVALID: ${SECRET_MARKER}`);
    const invalid = await captureErrorsResult(() => call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE }));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'PHONE_NUMBER_INVALID');
    assert.ok(!invalid.raw.includes(SECRET_MARKER));

    // Wrong code at sign-in keeps the INVALID_CREDENTIALS contract and attempt count.
    assert.equal((await call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE })).status, 200);
    const wrong = await captureErrorsResult(() => call('POST', '/api/telegram/auth/sign-in', admin, { code: '00000' }));
    assert.equal(wrong.status, 400);
    assert.equal(wrong.data.code, 'INVALID_CREDENTIALS');
    assert.equal(wrong.data.message, 'The confirmation code is incorrect.');
    assert.equal(wrong.data.attemptsRemaining, 4);
  });
});

test('S5: sync and select errors are mapped; bad chat ids are rejected up front', async () => {
  const adapter = new MockTelegramClientAdapter();
  await withApi(adapter, async ({ token, call }) => {
    const admin = await token();
    await call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE });
    await call('POST', '/api/telegram/auth/sign-in', admin, { code: '12345' });

    adapter.nextError = new Error(`AUTH_KEY_UNREGISTERED: ${SECRET_MARKER}`);
    const sync = await captureErrorsResult(() => call('POST', '/api/telegram/channels/sync', admin));
    assert.equal(sync.status, 409);
    assert.equal(sync.data.code, 'TELEGRAM_SESSION_INVALID');
    assert.ok(!sync.raw.includes(SECRET_MARKER));

    const badId = await call('POST', '/api/telegram/channels/select', admin, { telegramChatId: 'abc', selected: true });
    assert.equal(badId.status, 400);
    const unknown = await call('POST', '/api/telegram/channels/select', admin, { telegramChatId: '424242', selected: true });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.data.code, 'CHANNEL_NOT_FOUND');
    assert.ok(!unknown.raw.includes('424242'), 'does not echo internal error text');
  });
});

test('S5: toClientTelegramError handles GramJS RPC errors and flood waits', () => {
  assert.deepEqual(toClientTelegramError({ errorMessage: 'PHONE_CODE_EXPIRED' }).code, 'CODE_EXPIRED');
  const flood = toClientTelegramError({ errorMessage: 'FLOOD_WAIT_42' });
  assert.equal(flood.status, 429);
  assert.match(flood.message, /42 seconds/);
  const gramjsText = toClientTelegramError(new Error('400: PASSWORD_HASH_INVALID (caused by auth.CheckPassword)'));
  assert.equal(gramjsText.code, 'INVALID_CREDENTIALS');
  const own = toClientTelegramError(new Error('Telegram rate limit exceeded. Please wait 30 seconds before retrying.'));
  assert.equal(own.status, 429);
  assert.equal(toClientTelegramError('weird').code, 'TELEGRAM_ERROR');
});

// ---------------- S6 ----------------

test('S6: concurrent sign-in requests for one workspace are refused while one is in flight', async () => {
  const adapter = new SlowSignInAdapter();
  await withApi(adapter, async ({ token, call, repository }) => {
    const admin = await token();
    assert.equal((await call('POST', '/api/telegram/auth/send-code', admin, { phoneNumber: PHONE })).status, 200);

    const first = call('POST', '/api/telegram/auth/sign-in', admin, { code: '00000' });
    const releaseFirst = await heldSignIn(adapter);

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => call('POST', '/api/telegram/auth/sign-in', admin, { code: '11111' })),
    );
    for (const res of concurrent) {
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'SIGN_IN_IN_PROGRESS');
    }

    releaseFirst();
    const firstRes = await captureErrorsResult(() => first);
    assert.equal(firstRes.data.code, 'INVALID_CREDENTIALS');
    // Only the one real attempt was counted.
    assert.equal((await repository.getConnection(WORKSPACE))?.attemptCount, 1);

    // The lock is released afterwards.
    const next = call('POST', '/api/telegram/auth/sign-in', admin, { code: '12345' });
    (await heldSignIn(adapter))();
    assert.equal((await next).data.status, 'CONNECTED');
  });
});

/** Runs a request while silencing (and discarding) expected error logs. */
async function captureErrorsResult<T>(run: () => Promise<T>): Promise<T> {
  let result!: T;
  await captureErrors(async () => { result = await run(); });
  return result;
}
