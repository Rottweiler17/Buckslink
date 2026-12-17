import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { MockTelegramClientAdapter } from '../services/telegram-listener/src/telegram-client-adapter.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { InMemoryRateLimiter, signToken } from '../services/api/src/auth.js';

const TEST_SECRET = 'buckslink-test-secret-at-least-32-characters-long';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WORKSPACE_A = '00000000-0000-0000-0000-000000000001';
const WORKSPACE_B = '00000000-0000-0000-0000-000000000002';

async function createValidSession(
  repo: FixtureObservatoryRepository,
  workspaceId: string,
  role: 'ADMIN' | 'OPERATOR' | 'VIEWER' = 'ADMIN',
  userId = `test-user-${role.toLowerCase()}`
): Promise<string> {
  // The API re-checks workspace membership on every request (audit S4), so a test session
  // needs a real membership, as a real login would have.
  await repo.addWorkspaceMember(workspaceId, userId, role);
  const sessionId = `test-sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const expiresAtMs = now + 3600_000;
  await repo.createSession({
    id: sessionId,
    userId,
    workspaceId,
    role,
    expiresAt: new Date(expiresAtMs).toISOString(),
    createdAt: new Date(now).toISOString(),
  });
  return signToken(
    {
      sessionId,
      userId,
      workspaceId,
      role,
      issuedAt: now,
      expiresAt: expiresAtMs,
    },
    TEST_SECRET
  );
}

test('TelegramSessionCrypto: encrypts and decrypts with AES-256-GCM and workspace AAD', () => {
  const crypto = new TelegramSessionCrypto(TEST_KEY);
  const plaintext = '1B0rMockTelegramSessionStringPayload==';

  const ciphertext = crypto.encrypt(plaintext, WORKSPACE_A);
  assert.match(ciphertext, /^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);

  const decrypted = crypto.decrypt(ciphertext, WORKSPACE_A);
  assert.equal(decrypted, plaintext);

  // Fails closed if decrypted with different workspace AAD
  assert.throws(
    () => crypto.decrypt(ciphertext, WORKSPACE_B),
    /Unsupported state or unable to authenticate data|Malformed encryption/
  );

  // Fails closed if corrupted
  assert.throws(
    () => crypto.decrypt('v1:0000:1111:2222', WORKSPACE_A),
    /Malformed encryption metadata/
  );
});

test('Telegram API: End-to-end connection handshake, 2FA, rate limits, and channel discovery', async () => {
  const repository = new FixtureObservatoryRepository();
  const adapter = new MockTelegramClientAdapter();
  const sessionCrypto = new TelegramSessionCrypto(TEST_KEY);

  const server = createObservatoryApi(
    {
      NODE_ENV: 'test',
      AUTH_SECRET: TEST_SECRET,
      AUTH_ENFORCED: true,
      TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY,
    },
    repository,
    new InMemoryRateLimiter(),
    adapter,
    sessionCrypto
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adminTokenA = await createValidSession(repository, WORKSPACE_A, 'ADMIN');
    const viewerTokenA = await createValidSession(repository, WORKSPACE_A, 'VIEWER');
    const adminTokenB = await createValidSession(repository, WORKSPACE_B, 'ADMIN');

    // 1. Initial connection check (Viewer permitted)
    const initialConnRes = await fetch(`${baseUrl}/api/telegram/connection`, {
      headers: { authorization: `Bearer ${viewerTokenA}` },
    });
    if (initialConnRes.status !== 200) {
      console.error('Debug initialConnRes:', initialConnRes.status, await initialConnRes.text());
    }
    assert.equal(initialConnRes.status, 200);
    const initialConn = await initialConnRes.json();
    assert.equal(initialConn.status, 'DISCONNECTED');

    // 2. RBAC check: Viewer cannot initiate handshake (requires ADMIN)
    const viewerSendCode = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${viewerTokenA}` },
      body: JSON.stringify({ phoneNumber: '+12025550100' }),
    });
    assert.equal(viewerSendCode.status, 403);

    // 3. Admin initiates handshake (POST /api/telegram/auth/send-code)
    const sendCodeRes = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ phoneNumber: '+12025550100' }),
    });
    assert.equal(sendCodeRes.status, 200);
    const sendCodeData = await sendCodeRes.json();
    assert.equal(sendCodeData.status, 'PENDING_AUTH');
    assert.equal(sendCodeData.phoneNumber, '+12025550100');
    assert(sendCodeData.flowExpiresAt);

    // 4. Verify connection status transitioned to PENDING_AUTH
    const pendingConnRes = await fetch(`${baseUrl}/api/telegram/connection`, {
      headers: { authorization: `Bearer ${viewerTokenA}` },
    });
    const pendingConn = await pendingConnRes.json();
    assert.equal(pendingConn.status, 'PENDING_AUTH');
    // VIEWER sees a masked number; only ADMIN receives the full number.
    assert.equal(pendingConn.phoneNumber, '+*******0100');
    assert.equal(pendingConn.phoneNumberMasked, true);
    // Ensure plaintext session is never exposed in response
    assert.equal(pendingConn.sessionEncrypted, undefined);
    assert.equal(pendingConn.flowStateEncrypted, undefined);

    // 5. Complete sign-in with code (POST /api/telegram/auth/sign-in)
    const signInRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345' }),
    });
    assert.equal(signInRes.status, 200);
    const signInData = await signInRes.json();
    assert.equal(signInData.status, 'CONNECTED');
    assert.equal(signInData.connection?.firstName, 'TestTrader');

    // 6. Synchronize channels (POST /api/telegram/channels/sync)
    const syncRes = await fetch(`${baseUrl}/api/telegram/channels/sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminTokenA}` },
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.equal(syncData.syncedCount, 3);
    assert.equal(syncData.channels.length, 3);

    // 7. Verify rate limit on channel sync (1 per 60s)
    const rapidSync = await fetch(`${baseUrl}/api/telegram/channels/sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminTokenA}` },
    });
    assert.equal(rapidSync.status, 429);

    // 8. Select a channel to allowlist (POST /api/telegram/channels/select)
    const selectRes = await fetch(`${baseUrl}/api/telegram/channels/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ telegramChatId: '10001', selected: true }),
    });
    assert.equal(selectRes.status, 200);
    const selectData = await selectRes.json();
    assert.equal(selectData.channel.isSelected, true);
    assert.equal(selectData.sourceCreated, true);

    // 9. Verify channel directory list reflects isSelected
    const channelsRes = await fetch(`${baseUrl}/api/telegram/channels`, {
      headers: { authorization: `Bearer ${viewerTokenA}` },
    });
    const channelsData = await channelsRes.json();
    const goldChannel = channelsData.channels.find((c: { telegramChatId: string }) => c.telegramChatId === '10001');
    assert(goldChannel);
    assert.equal(goldChannel.isSelected, true);

    // 10. Cross-workspace isolation test:
    // Workspace B synchronizes channels and selects 10001
    await repository.upsertConnection?.({
      workspaceId: WORKSPACE_B,
      phoneNumber: '+12025550222',
      sessionEncrypted: sessionCrypto.encrypt('mock_authenticated_session_+12025550222', WORKSPACE_B),
      status: 'CONNECTED',
    });

    const syncB = await fetch(`${baseUrl}/api/telegram/channels/sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminTokenB}` },
    });
    assert.equal(syncB.status, 200);

    // Workspace B deselects 10001
    const deselectB = await fetch(`${baseUrl}/api/telegram/channels/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenB}` },
      body: JSON.stringify({ telegramChatId: '10001', selected: false }),
    });
    assert.equal(deselectB.status, 200);

    // Verify Workspace A's channel selection and source remains enabled!
    const sourceA = await repository.getSource?.('10001', WORKSPACE_A);
    assert(sourceA);
    assert.equal(sourceA.enabled, true);
    assert.equal(sourceA.workspaceId, WORKSPACE_A);

    // 11. 2FA challenge flow verification (phone ending in 222).
    // A new login cannot start over a connected account, so disconnect first.
    const disconnectBefore2FA = await fetch(`${baseUrl}/api/telegram/connection/disconnect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminTokenA}` },
    });
    assert.equal(disconnectBefore2FA.status, 200);

    const sendCode2FARes = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ phoneNumber: '+12025550222' }),
    });
    assert.equal(sendCode2FARes.status, 200);

    // Code alone triggers REQUIRES_2FA
    const signIn2FARes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345' }),
    });
    assert.equal(signIn2FARes.status, 200);
    const signIn2FAData = await signIn2FARes.json();
    assert.equal(signIn2FAData.status, 'REQUIRES_2FA');
    assert.equal(signIn2FAData.requiresPassword, true);

    // Providing correct 2FA password completes login
    const signInWithPwdRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345', password: 'Secret2FA!' }),
    });
    assert.equal(signInWithPwdRes.status, 200);
    const final2FAData = await signInWithPwdRes.json();
    assert.equal(final2FAData.status, 'CONNECTED');

    // 12. Disconnect cleans up connection
    const disconnectRes = await fetch(`${baseUrl}/api/telegram/connection/disconnect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminTokenA}` },
    });
    assert.equal(disconnectRes.status, 200);
    const finalConn = await repository.getConnection?.(WORKSPACE_A);
    assert.equal(finalConn, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Telegram API: send-code rate limiting enforces 60m window, dual workspace and IP limits, and retry-after header', async () => {
  const repository = new FixtureObservatoryRepository();
  const adapter = new MockTelegramClientAdapter();
  const sessionCrypto = new TelegramSessionCrypto(TEST_KEY);

  const server = createObservatoryApi(
    {
      NODE_ENV: 'test',
      AUTH_SECRET: TEST_SECRET,
      AUTH_ENFORCED: true,
      TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY,
      TRUST_PROXY: true,
    },
    repository,
    new InMemoryRateLimiter(),
    adapter,
    sessionCrypto
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adminTokenA = await createValidSession(repository, WORKSPACE_A, 'ADMIN');
    const adminTokenB = await createValidSession(repository, WORKSPACE_B, 'ADMIN');

    const IP_1 = '198.51.100.1';
    const IP_2 = '198.51.100.2';

    // 1. Workspace A from IP_1 sends 3 codes within window (All 3 accepted)
    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${adminTokenA}`,
          'x-forwarded-for': IP_1,
        },
        body: JSON.stringify({ phoneNumber: `+1202555010${i}` }),
      });
      assert.equal(res.status, 200, `Request ${i} for Workspace A should succeed`);
    }

    // 2. Request 4 for Workspace A from IP_1 must be blocked (HTTP 429)
    const blockedWsA = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${adminTokenA}`,
        'x-forwarded-for': IP_1,
      },
      body: JSON.stringify({ phoneNumber: '+12025550109' }),
    });
    assert.equal(blockedWsA.status, 429);
    const retryAfter = blockedWsA.headers.get('retry-after');
    assert.ok(retryAfter, 'Must contain retry-after header');
    assert.ok(Number(retryAfter) > 0);
    const blockedWsAData = await blockedWsA.json();
    assert.equal(blockedWsAData.code, 'RATE_LIMIT_EXCEEDED');

    // 3. Workspace B from SAME IP_1 must be blocked by IP limit!
    const blockedIp = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${adminTokenB}`,
        'x-forwarded-for': IP_1,
      },
      body: JSON.stringify({ phoneNumber: '+12025550201' }),
    });
    assert.equal(blockedIp.status, 429);
    const blockedIpData = await blockedIp.json();
    assert.match(blockedIpData.message, /IP address/);

    // 4. Workspace B from DIFFERENT IP_2 succeeds independently
    const allowedWsB = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${adminTokenB}`,
        'x-forwarded-for': IP_2,
      },
      body: JSON.stringify({ phoneNumber: '+12025550201' }),
    });
    assert.equal(allowedWsB.status, 200);

    // 5. Untrusted proxy fallback test: with TRUST_PROXY: false, client cannot spoof IP header
    const nonProxyServer = createObservatoryApi(
      {
        NODE_ENV: 'test',
        AUTH_SECRET: TEST_SECRET,
        AUTH_ENFORCED: true,
        TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY,
        TRUST_PROXY: false,
      },
      repository,
      new InMemoryRateLimiter(),
      adapter,
      sessionCrypto
    );
    await new Promise<void>((resolve) => nonProxyServer.listen(0, '127.0.0.1', () => resolve()));
    const nonProxyPort = (nonProxyServer.address() as AddressInfo).port;

    try {
      const spoofRes = await fetch(`http://127.0.0.1:${nonProxyPort}/api/telegram/auth/send-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${adminTokenB}`,
          'x-forwarded-for': '1.2.3.4, 5.6.7.8',
        },
        body: JSON.stringify({ phoneNumber: '+12025550202' }),
      });
      assert.equal(spoofRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => nonProxyServer.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Telegram API: 5-attempt brute-force protection invalidates flow across invalid codes and 2FA passwords', async () => {
  const repository = new FixtureObservatoryRepository();
  const adapter = new MockTelegramClientAdapter();
  const sessionCrypto = new TelegramSessionCrypto(TEST_KEY);

  const server = createObservatoryApi(
    {
      NODE_ENV: 'test',
      AUTH_SECRET: TEST_SECRET,
      AUTH_ENFORCED: true,
      TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY,
    },
    repository,
    new InMemoryRateLimiter(),
    adapter,
    sessionCrypto
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adminTokenA = await createValidSession(repository, WORKSPACE_A, 'ADMIN');

    // 1. Initiate login flow (send-code)
    const sendCodeRes = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ phoneNumber: '+12025550100' }),
    });
    assert.equal(sendCodeRes.status, 200);

    // Initial connection attemptCount is 0
    let conn = await repository.getConnection?.(WORKSPACE_A);
    assert.equal(conn?.attemptCount, 0);

    // 2. Submit 4 invalid verification codes (All 4 return 400 with attemptsRemaining)
    for (let attempt = 1; attempt <= 4; attempt++) {
      const wrongCodeRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
        body: JSON.stringify({ code: `wrong_${attempt}` }),
      });
      assert.equal(wrongCodeRes.status, 400);
      const data = await wrongCodeRes.json();
      assert.equal(data.code, 'INVALID_CREDENTIALS');
      assert.equal(data.attemptsRemaining, 5 - attempt);

      conn = await repository.getConnection?.(WORKSPACE_A);
      assert.equal(conn?.attemptCount, attempt);
      assert.equal(conn?.status, 'PENDING_AUTH');
    }

    // 3. Submit 5th invalid attempt -> must trigger FLOW_INVALIDATED and set status to ERROR
    const fifthAttemptRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: 'wrong_5' }),
    });
    assert.equal(fifthAttemptRes.status, 400);
    const fifthData = await fifthAttemptRes.json();
    assert.equal(fifthData.code, 'FLOW_INVALIDATED');
    assert.equal(fifthData.attemptsRemaining, 0);

    // Verify stored connection is permanently invalidated
    conn = await repository.getConnection?.(WORKSPACE_A);
    assert.equal(conn?.status, 'ERROR');
    assert.equal(conn?.flowStateEncrypted, undefined);
    assert.equal(conn?.attemptCount, 5);

    // 4. Any subsequent attempt (even with the correct code!) is rejected with NO_PENDING_AUTH
    const postInvalidRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345' }),
    });
    assert.equal(postInvalidRes.status, 400);
    const postInvalidData = await postInvalidRes.json();
    assert.equal(postInvalidData.code, 'NO_PENDING_AUTH');

    // 5. Test 2FA password attempts also count against the limit:
    // Start fresh login with 2FA phone (ends in 222)
    const send2FARes = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ phoneNumber: '+12025550222' }),
    });
    assert.equal(send2FARes.status, 200);

    // Enter correct code to transition to REQUIRES_2FA
    const code2FARes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345' }),
    });
    assert.equal(code2FARes.status, 200);
    const code2FAData = await code2FARes.json();
    assert.equal(code2FAData.status, 'REQUIRES_2FA');

    // Submit wrong 2FA passwords
    for (let attempt = 1; attempt <= 4; attempt++) {
      const wrongPwdRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
        body: JSON.stringify({ code: '12345', password: `WrongPassword_${attempt}` }),
      });
      assert.equal(wrongPwdRes.status, 400);
      const data = await wrongPwdRes.json();
      assert.equal(data.code, 'INVALID_CREDENTIALS');
      assert.equal(data.attemptsRemaining, 5 - attempt);
    }

    // 5th wrong 2FA password invalidates flow
    const fifthPwdRes = await fetch(`${baseUrl}/api/telegram/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminTokenA}` },
      body: JSON.stringify({ code: '12345', password: 'WrongPassword_5' }),
    });
    assert.equal(fifthPwdRes.status, 400);
    const fifthPwdData = await fifthPwdRes.json();
    assert.equal(fifthPwdData.code, 'FLOW_INVALIDATED');
    assert.equal(fifthPwdData.attemptsRemaining, 0);

    conn = await repository.getConnection?.(WORKSPACE_A);
    assert.equal(conn?.status, 'ERROR');
    assert.equal(conn?.flowStateEncrypted, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
