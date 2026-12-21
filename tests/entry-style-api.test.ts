/** Per-channel entry style via the API (owner decision 2026-12-21). Synthetic data only. */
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
const WS = '00000000-0000-0000-0000-000000000001';
const OTHER_WS = '00000000-0000-0000-0000-000000000077';
const CHANNEL = '-1009990000001';
type Role = 'ADMIN' | 'OPERATOR' | 'VIEWER';

async function withApi(run: (ctx: {
  repository: FixtureObservatoryRepository;
  call: (method: string, path: string, role: Role, body?: unknown, workspaceId?: string) => Promise<{ status: number; data: Record<string, unknown> & Array<Record<string, unknown>> }>;
}) => Promise<void>): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  const server = createObservatoryApi(
    { NODE_ENV: 'test', AUTH_SECRET: TEST_SECRET, AUTH_ENFORCED: true, TELEGRAM_SESSION_ENCRYPTION_KEY: TEST_KEY },
    repository, new InMemoryRateLimiter(), new MockTelegramClientAdapter(), new TelegramSessionCrypto(TEST_KEY),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, role: Role, body?: unknown, workspaceId = WS) => {
    const sessionId = `sess-${Math.random().toString(36).slice(2)}`;
    const userId = `synthetic-${role}-${workspaceId.slice(-2)}`;
    const now = Date.now();
    const expiresAt = now + 3_600_000;
    await repository.addWorkspaceMember(workspaceId, userId, role);
    await repository.createSession({ id: sessionId, userId, workspaceId, role, expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date(now).toISOString() });
    const token = signToken({ sessionId, userId, workspaceId, role, issuedAt: now, expiresAt }, TEST_SECRET);
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    await run({ repository, call });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('entry style: defaults to PRICE_RELATIVE, ADMIN can change it, others cannot, input is validated', async () => {
  await withApi(async ({ repository, call }) => {
    await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WS);
    let sources = await call('GET', '/api/sources', 'VIEWER');
    assert.equal(sources.data[0].entryStyle, 'PRICE_RELATIVE');

    assert.equal((await call('PUT', '/api/sources/entry-style', 'OPERATOR', { telegramChatId: CHANNEL, entryStyle: 'ALWAYS_MARKET' })).status, 403);
    assert.equal((await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: CHANNEL, entryStyle: 'SOMETHING' })).data.code, 'INVALID_ENTRY_STYLE');
    assert.equal((await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: CHANNEL, entryStyle: 'ALWAYS_MARKET', extra: 1 })).status, 400);
    assert.equal((await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: '-1001234', entryStyle: 'ALWAYS_MARKET' })).data.code, 'SOURCE_NOT_FOUND');
    assert.equal((await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: CHANNEL, entryStyle: 'ALWAYS_MARKET' }, OTHER_WS)).status, 404, 'another workspace cannot change it');

    const ok = await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: CHANNEL, entryStyle: 'ALWAYS_MARKET' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.entryStyle, 'ALWAYS_MARKET');

    // Re-saving the allowlist entry keeps the style.
    await call('PUT', '/api/sources', 'ADMIN', { telegramChatId: CHANNEL, displayTitle: 'Renamed', enabled: true });
    sources = await call('GET', '/api/sources', 'VIEWER');
    assert.deepEqual([sources.data[0].displayTitle, sources.data[0].entryStyle], ['Renamed', 'ALWAYS_MARKET']);
  });
});

test('entry style: messages and signals carry the rule for their channel', async () => {
  await withApi(async ({ repository, call }) => {
    await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WS);
    await repository.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: 'SELL AUDJPY @ 104.440\nSL : 104.790 (-35)\nTP : 103.940 (+50)', messageAt: new Date().toISOString() }, WS);

    let messages = await call('GET', '/api/messages', 'VIEWER');
    let resolution = messages.data[0].entryResolution as { style: string; orderType: string; rule: string };
    assert.deepEqual([resolution.style, resolution.orderType], ['PRICE_RELATIVE', 'UNRESOLVED']);
    assert.match(resolution.rule, /SELL LIMIT at 104\.440 if the current price is below it; otherwise SELL at market/);

    await call('PUT', '/api/sources/entry-style', 'ADMIN', { telegramChatId: CHANNEL, entryStyle: 'ALWAYS_MARKET' });
    messages = await call('GET', '/api/messages', 'VIEWER');
    resolution = messages.data[0].entryResolution as { style: string; orderType: string; rule: string };
    assert.deepEqual([resolution.style, resolution.orderType], ['ALWAYS_MARKET', 'MARKET']);

    const signals = await call('GET', '/api/signals', 'VIEWER');
    const signal = signals.data[0] as { entrySpecification: { type: string }; entryResolution: { style: string; orderType: string } };
    assert.equal(signal.entrySpecification.type, 'AT_PRICE');
    assert.deepEqual([signal.entryResolution.style, signal.entryResolution.orderType], ['ALWAYS_MARKET', 'MARKET']);
  });
});

test('simulation: AT_PRICE entries are resolved with the current price and the channel style', async () => {
  await withApi(async ({ call }) => {
    const base = {
      instrument: 'XAUUSD',
      direction: 'SELL',
      entrySpecification: { type: 'AT_PRICE', price: '4185' },
      stopLoss: '4193',
      takeProfitLevels: ['4178'],
      accountConfig: {
        accountId: 'sim', currency: 'USD', balance: 10000, equity: 10000,
        riskPerTrade: { mode: 'PERCENTAGE', value: 1 }, maxDailyLoss: { mode: 'PERCENTAGE', value: 4 },
      },
      marketContext: { currentSpreadPips: 1 },
    };
    const limit = await call('POST', '/api/simulation/evaluate', 'OPERATOR', { ...base, marketContext: { currentSpreadPips: 1, currentMarketPrice: 4180 } });
    assert.equal(limit.status, 200);
    assert.deepEqual([(limit.data.entryResolution as { orderType: string }).orderType, (limit.data.entryResolution as { price: string }).price], ['LIMIT', '4185']);

    const market = await call('POST', '/api/simulation/evaluate', 'OPERATOR', { ...base, marketContext: { currentSpreadPips: 1, currentMarketPrice: 4188 } });
    assert.deepEqual([(market.data.entryResolution as { orderType: string }).orderType, (market.data.entryResolution as { price: string }).price], ['MARKET', '4188']);

    const unresolved = await call('POST', '/api/simulation/evaluate', 'OPERATOR', base);
    assert.equal((unresolved.data.entryResolution as { orderType: string }).orderType, 'UNRESOLVED');
    assert.notEqual(unresolved.data.decision, undefined, 'still evaluated, at the stated price');

    const always = await call('POST', '/api/simulation/evaluate', 'OPERATOR', { ...base, entryStyle: 'ALWAYS_MARKET', marketContext: { currentSpreadPips: 1, currentMarketPrice: 4180 } });
    assert.equal((always.data.entryResolution as { orderType: string }).orderType, 'MARKET');

    assert.equal((await call('POST', '/api/simulation/evaluate', 'OPERATOR', { ...base, entryStyle: 'NOPE' })).status, 400);
  });
});
