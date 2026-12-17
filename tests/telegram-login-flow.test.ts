import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { MockTelegramClientAdapter } from '../services/telegram-listener/src/telegram-client-adapter.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { InMemoryRateLimiter, signToken } from '../services/api/src/auth.js';

// Synthetic values only. The mock adapter treats phone numbers ending in 222 as 2FA-protected.
const TEST_SECRET = 'buckslink-test-secret-at-least-32-characters-long';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const PHONE_2FA = '+12025550222';
const PHONE_PLAIN = '+12025550100';
const MOCK_CODE = '12345';
const MOCK_2FA_PASSWORD = 'Secret2FA!';

interface Harness {
  repository: FixtureObservatoryRepository;
  call: (path: string, token: string, body?: unknown) => Promise<{ status: number; data: Record<string, unknown> }>;
  token: (role?: 'ADMIN' | 'VIEWER') => Promise<string>;
}

async function withApi(run: (h: Harness) => Promise<void>): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  const server = createObservatoryApi(
    { NODE_ENV: 'test', AUTH_SECRET: TEST_SECRET, AUTH_ENFORCED: true, TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY },
    repository,
    new InMemoryRateLimiter(),
    new MockTelegramClientAdapter(),
    new TelegramSessionCrypto(TEST_KEY),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const token = async (role: 'ADMIN' | 'VIEWER' = 'ADMIN'): Promise<string> => {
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

  const call: Harness['call'] = async (path, bearer, body) => {
    const isGet = body === undefined && path === '/api/telegram/connection';
    const res = await fetch(`${baseUrl}${path}`, {
      method: isGet ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };

  try {
    await run({ repository, call, token });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('2FA step completes with the password alone (page reload loses the typed code)', async () => {
  await withApi(async ({ call, token, repository }) => {
    const admin = await token();
    assert.equal((await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_2FA })).status, 200);

    const codeStep = await call('/api/telegram/auth/sign-in', admin, { code: MOCK_CODE });
    assert.equal(codeStep.status, 200);
    assert.equal(codeStep.data.status, 'REQUIRES_2FA');

    // Missing password at the 2FA stage: rejected, and no verification attempt consumed.
    const missing = await call('/api/telegram/auth/sign-in', admin, {});
    assert.equal(missing.status, 400);
    assert.equal(missing.data.code, 'PASSWORD_REQUIRED');
    assert.equal((await repository.getConnection(WORKSPACE))?.attemptCount ?? 0, 0);

    // After a reload the dashboard sends only the password.
    const passwordStep = await call('/api/telegram/auth/sign-in', admin, { password: MOCK_2FA_PASSWORD });
    assert.equal(passwordStep.status, 200);
    assert.equal(passwordStep.data.status, 'CONNECTED');
  });
});

test('code stage requires the code; a supplied password never bypasses code verification', async () => {
  await withApi(async ({ call, token, repository }) => {
    const admin = await token();
    assert.equal((await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_2FA })).status, 200);

    // Password only, at the code stage: rejected without consuming an attempt.
    const passwordOnly = await call('/api/telegram/auth/sign-in', admin, { password: MOCK_2FA_PASSWORD });
    assert.equal(passwordOnly.status, 400);
    assert.equal(passwordOnly.data.code, 'CODE_REQUIRED');
    assert.equal((await repository.getConnection(WORKSPACE))?.attemptCount ?? 0, 0);

    // Wrong code plus the correct 2FA password: must still fail as an invalid code.
    const wrongCode = await call('/api/telegram/auth/sign-in', admin, { code: '00000', password: MOCK_2FA_PASSWORD });
    assert.equal(wrongCode.status, 400);
    assert.equal(wrongCode.data.code, 'INVALID_CREDENTIALS');
    assert.equal(wrongCode.data.attemptsRemaining, 4);
    assert.equal((await repository.getConnection(WORKSPACE))?.status, 'PENDING_AUTH');
  });
});

test('cancel wipes the pending flow server-side so it cannot reappear', async () => {
  await withApi(async ({ call, token, repository }) => {
    const admin = await token();
    const viewer = await token('VIEWER');
    assert.equal((await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_PLAIN })).status, 200);

    assert.equal((await call('/api/telegram/auth/cancel', viewer)).status, 403);

    const cancelled = await call('/api/telegram/auth/cancel', admin);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.status, 'DISCONNECTED');
    assert.equal(await repository.getConnection(WORKSPACE), undefined);

    // What the dashboard sees on its next refresh.
    const after = await call('/api/telegram/connection', viewer);
    assert.equal(after.data.status, 'DISCONNECTED');

    // The old code can no longer be used.
    const reuse = await call('/api/telegram/auth/sign-in', admin, { code: MOCK_CODE });
    assert.equal(reuse.status, 400);
    assert.equal(reuse.data.code, 'NO_PENDING_AUTH');

    // Cancelling with nothing pending is harmless.
    assert.equal((await call('/api/telegram/auth/cancel', admin)).status, 200);
  });
});

test('cancel works at the 2FA stage and never drops a connected account', async () => {
  await withApi(async ({ call, token, repository }) => {
    const admin = await token();
    await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_2FA });
    assert.equal((await call('/api/telegram/auth/sign-in', admin, { code: MOCK_CODE })).data.status, 'REQUIRES_2FA');
    assert.equal((await call('/api/telegram/auth/cancel', admin)).status, 200);
    assert.equal(await repository.getConnection(WORKSPACE), undefined);

    await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_PLAIN });
    assert.equal((await call('/api/telegram/auth/sign-in', admin, { code: MOCK_CODE })).data.status, 'CONNECTED');

    const refused = await call('/api/telegram/auth/cancel', admin);
    assert.equal(refused.status, 409);
    assert.equal(refused.data.code, 'NOT_PENDING');
    assert.equal((await repository.getConnection(WORKSPACE))?.status, 'CONNECTED');
  });
});

test('cancel does not reset the send-code rate limit', async () => {
  await withApi(async ({ call, token }) => {
    const admin = await token();
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_PLAIN })).status, 200);
      assert.equal((await call('/api/telegram/auth/cancel', admin)).status, 200);
    }
    assert.equal((await call('/api/telegram/auth/send-code', admin, { phoneNumber: PHONE_PLAIN })).status, 429);
  });
});
