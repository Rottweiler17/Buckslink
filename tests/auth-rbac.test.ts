import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword, signToken, verifyToken } from '../services/api/src/auth.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { DEFAULT_WORKSPACE_ID } from '../services/telegram-listener/src/repository.js';
import type { AuthSessionPayload } from '../packages/contracts/src/auth.js';

const testSecret = 'test-secret-key-for-buckslink-auth-suite-12345';
const enforcedConfig = {
  PIPSYNC_MODE: 'fixture' as const,
  API_HOST: '127.0.0.1',
  API_PORT: 3001,
  AUTH_SECRET: testSecret,
  AUTH_ENFORCED: true,
};

async function withEnforcedServer(
  repository: FixtureObservatoryRepository,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createObservatoryApi(enforcedConfig, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await repository.close();
  }
}

test('auth crypto: scrypt password hashing and constant-time verification', () => {
  const password = 'CorrectHorseBatteryStaple123!';
  const hash = hashPassword(password);

  assert.ok(hash.startsWith('scrypt$'), 'Hash must use scrypt prefix');
  assert.equal(verifyPassword(password, hash), true, 'Valid password must verify');
  assert.equal(verifyPassword('WrongPassword!', hash), false, 'Wrong password must fail');
  assert.equal(verifyPassword('', hash), false, 'Empty password must fail');
  assert.equal(verifyPassword(password, 'invalid-hash-string'), false, 'Malformed hash must fail gracefully');
});

test('auth tokens: HMAC-SHA256 signature verification and expiration handling', () => {
  const now = Date.now();
  const validPayload: AuthSessionPayload = {
    sessionId: randomUUID(),
    userId: 'user-01',
    workspaceId: DEFAULT_WORKSPACE_ID,
    role: 'VIEWER',
    issuedAt: now,
    expiresAt: now + 3600_000, // 1 hour in future
  };

  const token = signToken(validPayload, testSecret);
  const verified = verifyToken(token, testSecret);
  assert.equal(verified.valid, true);
  assert.equal(verified.payload?.userId, 'user-01');
  assert.equal(verified.payload?.role, 'VIEWER');

  // Tampered payload
  const parts = token.split('.');
  const tamperedPayload = Buffer.from(JSON.stringify({ ...validPayload, role: 'ADMIN' })).toString('base64url');
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
  const tamperedResult = verifyToken(tamperedToken, testSecret);
  assert.equal(tamperedResult.valid, false);
  assert.equal(tamperedResult.error, 'INVALID_SIGNATURE');

  // Expired token
  const expiredPayload: AuthSessionPayload = {
    ...validPayload,
    issuedAt: now - 7200_000,
    expiresAt: now - 3600_000, // 1 hour in past
  };
  const expiredToken = signToken(expiredPayload, testSecret);
  const expiredResult = verifyToken(expiredToken, testSecret);
  assert.equal(expiredResult.valid, false);
  assert.equal(expiredResult.error, 'SESSION_EXPIRED');
});

test('RBAC & Auth API: login generates valid token, strips password hash, and enforces roles', async () => {
  const repository = new FixtureObservatoryRepository();

  await withEnforcedServer(repository, async (baseUrl) => {
    // 1. Unauthenticated request to protected route is rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/messages`);
    assert.equal(unauthRes.status, 401);
    const unauthBody = await unauthRes.json() as { code: string };
    assert.equal(unauthBody.code, 'MISSING_AUTHORIZATION');

    // 2. Health check remains public
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);

    // 3. Login with wrong password rejected
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'WrongPassword!' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Login as VIEWER
    const viewerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'viewer@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(viewerLogin.status, 200);
    const viewerData = await viewerLogin.json() as { token: string; user: { email: string; passwordHash?: string }; role: string };
    assert.ok(viewerData.token);
    assert.equal(viewerData.role, 'VIEWER');
    assert.equal(viewerData.user.email, 'viewer@buckslink.local');
    assert.equal(viewerData.user.passwordHash, undefined, 'Password hash must never be returned');

    // 5. VIEWER can read messages and signals
    const viewerMessages = await fetch(`${baseUrl}/api/messages`, {
      headers: { authorization: `Bearer ${viewerData.token}` },
    });
    assert.equal(viewerMessages.status, 200);

    // 6. VIEWER is forbidden from mutating sources (403)
    const viewerSourceAttempt = await fetch(`${baseUrl}/api/sources`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${viewerData.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ telegramChatId: '100', displayTitle: 'Forbidden', enabled: true }),
    });
    assert.equal(viewerSourceAttempt.status, 403);
    const viewerSourceBody = await viewerSourceAttempt.json() as { code: string };
    assert.equal(viewerSourceBody.code, 'INSUFFICIENT_PERMISSIONS');

    // 7. VIEWER is forbidden from evaluating simulations (403)
    const viewerSimAttempt = await fetch(`${baseUrl}/api/simulation/evaluate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerData.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        instrument: 'XAUUSD',
        direction: 'BUY',
        entrySpecification: { type: 'MARKET', price: '2340.00' },
        stopLoss: '2330.00',
        accountConfig: {
          accountId: 'acc-1',
          currency: 'USD',
          balance: 10000,
          equity: 10000,
          riskPerTrade: { mode: 'PERCENTAGE', value: 1.0 },
          maxRiskPerTradePercent: 2.0,
          maxOpenPositions: 5,
          currentOpenPositionsCount: 0,
          maxTotalExposureLots: 10.0,
          currentTotalExposureLots: 0,
          maxDailyLoss: { mode: 'PERCENTAGE', value: 4.0 },
          dailyRealizedLoss: 0,
          maxAllowedSpreadPips: 3.0,
          slippageTolerancePips: 1.0,
        },
        marketContext: { currentSpreadPips: 1.0 },
      }),
    });
    assert.equal(viewerSimAttempt.status, 403);

    // 8. Login as OPERATOR
    const operatorLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'operator@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(operatorLogin.status, 200);
    const operatorData = await operatorLogin.json() as { token: string; role: string };
    assert.equal(operatorData.role, 'OPERATOR');

    // OPERATOR can evaluate simulations (200)
    const operatorSimSuccess = await fetch(`${baseUrl}/api/simulation/evaluate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorData.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        instrument: 'XAUUSD',
        direction: 'BUY',
        entrySpecification: { type: 'MARKET', price: '2340.00' },
        stopLoss: '2330.00',
        accountConfig: {
          accountId: 'acc-1',
          currency: 'USD',
          balance: 10000,
          equity: 10000,
          riskPerTrade: { mode: 'PERCENTAGE', value: 1.0 },
          maxRiskPerTradePercent: 2.0,
          maxOpenPositions: 5,
          currentOpenPositionsCount: 0,
          maxTotalExposureLots: 10.0,
          currentTotalExposureLots: 0,
          maxDailyLoss: { mode: 'PERCENTAGE', value: 4.0 },
          dailyRealizedLoss: 0,
          maxAllowedSpreadPips: 3.0,
          slippageTolerancePips: 1.0,
        },
        marketContext: { currentSpreadPips: 1.0 },
      }),
    });
    assert.equal(operatorSimSuccess.status, 200);

    // OPERATOR is forbidden from modifying sources (403)
    const operatorSourceAttempt = await fetch(`${baseUrl}/api/sources`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${operatorData.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ telegramChatId: '100', displayTitle: 'Forbidden', enabled: true }),
    });
    assert.equal(operatorSourceAttempt.status, 403);

    // 9. Login as ADMIN
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminData = await adminLogin.json() as { token: string; role: string };
    assert.equal(adminData.role, 'ADMIN');

    // ADMIN can update sources (200)
    const adminSourceSuccess = await fetch(`${baseUrl}/api/sources`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminData.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ telegramChatId: '100', displayTitle: 'Allowed', enabled: true }),
    });
    assert.equal(adminSourceSuccess.status, 200);

    // 10. Logout revokes session
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminData.token}` },
    });
    assert.equal(logoutRes.status, 200);

    // After logout, token is rejected as SESSION_REVOKED (401)
    const afterLogoutRes = await fetch(`${baseUrl}/api/messages`, {
      headers: { authorization: `Bearer ${adminData.token}` },
    });
    assert.equal(afterLogoutRes.status, 401);
  });
});

test('workspace tenancy: strict tenant isolation between workspaces', async () => {
  const repository = new FixtureObservatoryRepository();

  // Create a second workspace and an operator in workspace 2
  const ws2 = await repository.createWorkspace('workspace-beta', 'Beta Workspace');
  const userBeta = {
    id: randomUUID(),
    email: 'trader@beta.local',
    fullName: 'Beta Trader',
    isActive: true,
    createdAt: new Date().toISOString(),
    passwordHash: hashPassword('Password123!', '73616c74797365637265743132333435'),
  };
  (repository as unknown as { users: Map<string, typeof userBeta> }).users.set(userBeta.id, userBeta);
  await repository.addWorkspaceMember(ws2.id, userBeta.id, 'OPERATOR');

  // Ingest data into Default Workspace
  await repository.upsertSource({ telegramChatId: '90001', displayTitle: 'Source Default', enabled: true }, DEFAULT_WORKSPACE_ID);
  await repository.ingest(
    {
      kind: 'new',
      sourceTelegramChatId: '90001',
      telegramMessageId: 'msg-default-1',
      text: 'BUY XAUUSD @ 2340 SL 2330',
      messageAt: '2026-10-23T00:00:00.000Z',
    },
    DEFAULT_WORKSPACE_ID,
  );

  // Ingest data into Workspace Beta
  await repository.upsertSource({ telegramChatId: '90002', displayTitle: 'Source Beta', enabled: true }, ws2.id);
  await repository.ingest(
    {
      kind: 'new',
      sourceTelegramChatId: '90002',
      telegramMessageId: 'msg-beta-1',
      text: 'SELL EURUSD @ 1.0500 SL 1.0550',
      messageAt: '2026-10-23T00:00:00.000Z',
    },
    ws2.id,
  );

  await withEnforcedServer(repository, async (baseUrl) => {
    // Login as Admin in Default Workspace
    const defaultLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'Password123!' }),
    });
    const defaultToken = ((await defaultLogin.json()) as { token: string }).token;

    // Login as Trader in Beta Workspace
    const betaLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'trader@beta.local', password: 'Password123!', workspaceSlug: 'workspace-beta' }),
    });
    const betaToken = ((await betaLogin.json()) as { token: string }).token;

    // Default workspace only sees its own messages and signals
    const defaultSignalsRes = await fetch(`${baseUrl}/api/signals`, {
      headers: { authorization: `Bearer ${defaultToken}` },
    });
    const defaultSignals = (await defaultSignalsRes.json()) as Array<{ instrument: string; id: string }>;
    assert.ok(defaultSignals.some((s) => s.instrument === 'XAUUSD'));
    assert.ok(!defaultSignals.some((s) => s.instrument === 'EURUSD'), 'Default workspace must not see Beta workspace signals');

    // Beta workspace only sees Beta messages and signals
    const betaSignalsRes = await fetch(`${baseUrl}/api/signals`, {
      headers: { authorization: `Bearer ${betaToken}` },
    });
    const betaSignals = (await betaSignalsRes.json()) as Array<{ instrument: string; id: string }>;
    assert.ok(betaSignals.some((s) => s.instrument === 'EURUSD'));
    assert.ok(!betaSignals.some((s) => s.instrument === 'XAUUSD'), 'Beta workspace must not see Default workspace signals');

    // Attempting to query Beta signal using Default workspace token returns 404
    const betaSigId = betaSignals[0].id;
    const leakAttempt = await fetch(`${baseUrl}/api/signals/${betaSigId}`, {
      headers: { authorization: `Bearer ${defaultToken}` },
    });
    assert.equal(leakAttempt.status, 404, 'Cross-workspace signal lookup must fail with 404');
  });
});

test('security hardening: authentication rate limiting and safe failure responses', async () => {
  const repository = new FixtureObservatoryRepository();

  const tightRateLimitConfig = {
    ...enforcedConfig,
    AUTH_RATE_LIMIT_WINDOW_MS: 5000,
    AUTH_RATE_LIMIT_MAX_ATTEMPTS: 3,
  };

  const server = createObservatoryApi(tightRateLimitConfig, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 3 failed attempts
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@buckslink.local', password: 'WrongPassword!' }),
      });
      assert.equal(res.status, 401);
    }

    // 4th attempt should be blocked by rate limiter (429 Too Many Requests)
    const rateLimitedRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'WrongPassword!' }),
    });
    assert.equal(rateLimitedRes.status, 429);
    assert.ok(rateLimitedRes.headers.get('retry-after'), 'Retry-After header must be present');
    const rateLimitBody = (await rateLimitedRes.json()) as { code: string; retryAfterSeconds: number };
    assert.equal(rateLimitBody.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(rateLimitBody.retryAfterSeconds > 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await repository.close();
  }
});

test('security hardening: secure password change revokes all existing sessions', async () => {
  const repository = new FixtureObservatoryRepository();

  await withEnforcedServer(repository, async (baseUrl) => {
    // 1. Initial login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(loginRes.status, 200);
    const initialSession = (await loginRes.json()) as { token: string };
    const originalToken = initialSession.token;

    // 2. Change password with wrong current password fails (401)
    const badOldPwRes = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${originalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'IncorrectCurrentPassword!', newPassword: 'BrandNewSecurePassword456!' }),
    });
    assert.equal(badOldPwRes.status, 401);

    // 3. Change password with too-short new password fails (400)
    const shortPwRes = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${originalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'Password123!', newPassword: 'short' }),
    });
    assert.equal(shortPwRes.status, 400);

    // 4. Successful password change
    const successfulChangeRes = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${originalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'Password123!', newPassword: 'BrandNewSecurePassword456!' }),
    });
    assert.equal(successfulChangeRes.status, 200);
    const changeData = (await successfulChangeRes.json()) as { token: string };
    assert.ok(changeData.token, 'A fresh new token must be issued');

    // 5. Old session token must now be revoked (401 SESSION_REVOKED)
    const oldTokenQuery = await fetch(`${baseUrl}/api/messages`, {
      headers: { authorization: `Bearer ${originalToken}` },
    });
    assert.equal(oldTokenQuery.status, 401);
    const oldTokenBody = (await oldTokenQuery.json()) as { code: string };
    assert.equal(oldTokenBody.code, 'SESSION_REVOKED');

    // 6. Fresh token from password change can successfully access endpoints
    const freshTokenQuery = await fetch(`${baseUrl}/api/messages`, {
      headers: { authorization: `Bearer ${changeData.token}` },
    });
    assert.equal(freshTokenQuery.status, 200);

    // 7. Old password no longer works for login
    const oldLoginAttempt = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(oldLoginAttempt.status, 401);

    // 8. New password works for login
    const newLoginAttempt = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'BrandNewSecurePassword456!' }),
    });
    assert.equal(newLoginAttempt.status, 200);
  });
});

test('security hardening: password reset foundation prevents user enumeration', async () => {
  const repository = new FixtureObservatoryRepository();

  await withEnforcedServer(repository, async (baseUrl) => {
    // Both existing and non-existing accounts return identical safe response
    const existingRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local' }),
    });
    assert.equal(existingRes.status, 200);
    const existingBody = (await existingRes.json()) as { message: string };
    assert.ok(existingBody.message.includes('password reset instructions have been dispatched'));

    const nonExistingRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'unknown-user@does-not-exist.org' }),
    });
    assert.equal(nonExistingRes.status, 200);
    const nonExistingBody = (await nonExistingRes.json()) as { message: string };
    assert.equal(existingBody.message, nonExistingBody.message, 'Must not disclose account existence');
  });
});

test('security hardening: production guard blocks seeded dev users and dev passwords fail-closed', async () => {
  const repository = new FixtureObservatoryRepository();

  const productionConfig = {
    ...enforcedConfig,
    NODE_ENV: 'production' as const,
    AUTH_SECRET: 'a-very-long-production-grade-secret-key-32-bytes-minimum!',
  };

  const server = createObservatoryApi(productionConfig, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Attempting login with seeded dev account in production fails fail-closed (403)
    const devUserLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'AStrongProductionPassword123!' }),
    });
    assert.equal(devUserLogin.status, 403);
    const devUserBody = (await devUserLogin.json()) as { code: string };
    assert.equal(devUserBody.code, 'DEV_CREDENTIALS_DISALLOWED_IN_PRODUCTION');

    // 2. Attempting login with dev password in production fails fail-closed (403)
    const devPwLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'production-admin@buckslink.com', password: 'Password123!' }),
    });
    assert.equal(devPwLogin.status, 403);
    const devPwBody = (await devPwLogin.json()) as { code: string };
    assert.equal(devPwBody.code, 'DEV_CREDENTIALS_DISALLOWED_IN_PRODUCTION');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await repository.close();
  }
});

test('security hardening: security headers and CORS protection are attached to responses', async () => {
  const repository = new FixtureObservatoryRepository();

  const corsConfig = {
    ...enforcedConfig,
    CORS_ALLOWED_ORIGINS: 'https://app.buckslink.com',
  };

  const server = createObservatoryApi(corsConfig, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { origin: 'https://app.buckslink.com' },
    });
    assert.equal(res.status, 200);

    // Verify security headers
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    // Verify origin-specific CORS
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.buckslink.com');
    assert.equal(res.headers.get('vary'), 'Origin');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await repository.close();
  }
});
