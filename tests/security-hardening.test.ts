import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AUTH_SECRET, parseConfiguration } from '../services/api/src/config.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { MockTelegramClientAdapter } from '../services/telegram-listener/src/telegram-client-adapter.js';
import type { ApiConfiguration } from '../services/api/src/config.js';

const PRIVATE_SECRET = 'synthetic-test-secret-0123456789-abcdefghijklmnop';
const POSTGRES_BASE = { PIPSYNC_MODE: 'postgres', DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:5432/synthetic' };

async function withServer(options: Partial<ApiConfiguration>, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createObservatoryApi(options, new FixtureObservatoryRepository(), undefined, new MockTelegramClientAdapter());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('config: boolean flags parse "false" as false (no Boolean(string) coercion)', () => {
  assert.equal(parseConfiguration({ TRUST_PROXY: 'false' }).TRUST_PROXY, false);
  assert.equal(parseConfiguration({ TRUST_PROXY: 'FALSE' }).TRUST_PROXY, false);
  assert.equal(parseConfiguration({ TRUST_PROXY: '0' }).TRUST_PROXY, false);
  assert.equal(parseConfiguration({ TRUST_PROXY: 'true' }).TRUST_PROXY, true);
  assert.equal(parseConfiguration({}).TRUST_PROXY, false);
  assert.equal(parseConfiguration({ AUTH_ENFORCED: 'false' }).AUTH_ENFORCED, false);
  assert.equal(parseConfiguration({ AUTH_ENFORCED: '1' }).AUTH_ENFORCED, true);
  assert.throws(() => parseConfiguration({ TRUST_PROXY: 'maybe' }));
});

test('config: fails closed by default (auth enforced, no wildcard CORS)', () => {
  const configuration = parseConfiguration({});
  assert.equal(configuration.AUTH_ENFORCED, true);
  assert.ok(!configuration.CORS_ALLOWED_ORIGINS.split(',').includes('*'));
});

test('config: postgres mode requires enforced auth and a private AUTH_SECRET', () => {
  assert.throws(() => parseConfiguration({ ...POSTGRES_BASE }), /AUTH_SECRET/);
  assert.throws(() => parseConfiguration({ ...POSTGRES_BASE, AUTH_SECRET: DEFAULT_AUTH_SECRET }), /AUTH_SECRET/);
  assert.throws(() => parseConfiguration({ ...POSTGRES_BASE, AUTH_SECRET: 'too-short-secret-1234' }), /AUTH_SECRET/);
  assert.throws(() => parseConfiguration({ ...POSTGRES_BASE, AUTH_SECRET: PRIVATE_SECRET, AUTH_ENFORCED: 'false' }), /AUTH_ENFORCED/);
  const ok = parseConfiguration({ ...POSTGRES_BASE, AUTH_SECRET: PRIVATE_SECRET });
  assert.equal(ok.AUTH_ENFORCED, true);
});

test('API: anonymous requests are rejected by default', async () => {
  await withServer({ PIPSYNC_MODE: 'fixture' }, async (baseUrl) => {
    const connection = await fetch(`${baseUrl}/api/telegram/connection`);
    assert.equal(connection.status, 401);
    const disconnect = await fetch(`${baseUrl}/api/telegram/connection/disconnect`, { method: 'POST' });
    assert.equal(disconnect.status, 401);
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
  });
});

test('API: cross-site simple requests are refused even when anonymous access is explicitly enabled', async () => {
  await withServer({ PIPSYNC_MODE: 'fixture', AUTH_ENFORCED: false }, async (baseUrl) => {
    // text/plain body: a "simple" cross-site request that needs no CORS preflight.
    const textPlain = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ phoneNumber: '+15550000111' }),
    });
    assert.equal(textPlain.status, 415);
    assert.equal((await textPlain.json()).code, 'UNSUPPORTED_MEDIA_TYPE');

    // Body-less POST from a foreign origin.
    const foreign = await fetch(`${baseUrl}/api/telegram/connection/disconnect`, {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).code, 'ORIGIN_NOT_ALLOWED');

    // The allowed dashboard origin and server-to-server calls (no Origin) still work.
    const allowed = await fetch(`${baseUrl}/api/telegram/connection/disconnect`, {
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
    });
    assert.equal(allowed.status, 200);
    const serverToServer = await fetch(`${baseUrl}/api/telegram/auth/send-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+15550000111' }),
    });
    assert.equal(serverToServer.status, 200);
  });
});

test('API: login from a foreign origin is refused before credentials are checked', async () => {
  await withServer({ PIPSYNC_MODE: 'fixture' }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@buckslink.local', password: 'Password123!' }),
    });
    assert.equal(res.status, 403);
  });
});
