import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createObservatoryApi, createRuntimeRepository } from '../services/api/src/server.js';
import type { ObservatoryRepository } from '../services/telegram-listener/src/repository.js';

const fixtureConfiguration = {
  PIPSYNC_MODE: 'fixture' as const,
  API_HOST: '127.0.0.1',
  API_PORT: 3001,
  AUTH_SECRET: 'buckslink-dev-auth-secret-do-not-use-in-production-without-env',
  AUTH_ENFORCED: false,
};

async function withServer(repository: ObservatoryRepository, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createObservatoryApi(fixtureConfiguration, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await repository.close(); }
}

test('fixture runtime makes replayed synthetic observations visible through the API', async () => {
  const repository = await createRuntimeRepository(fixtureConfiguration);
  await withServer(repository, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/messages?limit=10`);
    const messages = await response.json() as Array<{ telegramMessageId: string; signal: { instrument?: string } }>;
    assert.equal(response.status, 200);
    assert.ok(messages.length >= 1);
    const msg1 = messages.find((m) => m.telegramMessageId === '1');
    assert.ok(msg1);
    assert.equal(msg1.signal.instrument, 'XAUUSD');
  });
});

test('API validates message query parameters and masks storage errors', async () => {
  const unavailableRepository: ObservatoryRepository = {
    upsertSource: async () => { throw new Error('not used'); }, ingest: async () => undefined,
    listMessages: async () => { throw new Error('postgres://secret@host/private'); },
    listSignals: async () => { throw new Error('postgres://secret@host/private'); },
    getSignal: async () => { throw new Error('postgres://secret@host/private'); },
    health: async () => false, close: async () => undefined
  };
  await withServer(unavailableRepository, async (baseUrl) => {
    const invalid = await fetch(`${baseUrl}/api/messages?limit=0`);
    assert.equal(invalid.status, 400);
    const unavailable = await fetch(`${baseUrl}/api/messages`);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: 'storage unavailable' });
  });
});

test('API forwards validated message limits to the selected repository', async () => {
  let requestedLimit: number | undefined;
  const repository: ObservatoryRepository = {
    upsertSource: async () => { throw new Error('not used'); }, ingest: async () => undefined,
    listMessages: async (limit) => { requestedLimit = limit; return []; },
    listSignals: async () => [],
    getSignal: async () => undefined,
    health: async () => true, close: async () => undefined
  };
  await withServer(repository, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/messages?limit=7`);
    assert.equal(response.status, 200);
    assert.equal(requestedLimit, 7);
  });
});

test('API masks storage health failures', async () => {
  const repository: ObservatoryRepository = {
    upsertSource: async () => { throw new Error('not used'); }, ingest: async () => undefined,
    listMessages: async () => [],
    listSignals: async () => [],
    getSignal: async () => undefined,
    health: async () => { throw new Error('postgres://secret@host/private'); }, close: async () => undefined
  };
  await withServer(repository, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { status: 'degraded', mode: 'fixture', telegram: 'not-connected', storage: 'unavailable' });
  });
});

test('API validates and applies source allowlisting configuration through its repository', async () => {
  const repository = await createRuntimeRepository(fixtureConfiguration);
  await withServer(repository, async (baseUrl) => {
    const invalid = await fetch(`${baseUrl}/api/sources`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ telegramChatId: 'invalid', displayTitle: '', enabled: true }) });
    assert.equal(invalid.status, 400);
    const valid = await fetch(`${baseUrl}/api/sources`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ telegramChatId: '10001', displayTitle: 'Synthetic source', enabled: false }) });
    assert.equal(valid.status, 200);
    const saved = await valid.json() as { telegramChatId: string; displayTitle: string; enabled: boolean };
    assert.equal(saved.telegramChatId, '10001');
    assert.equal(saved.displayTitle, 'Synthetic source');
    assert.equal(saved.enabled, false);
    assert.equal(await repository.ingest({ kind: 'new', sourceTelegramChatId: '10001', telegramMessageId: '99', text: 'BUY XAUUSD', messageAt: '2026-10-22T12:00:00.000Z' }), undefined);
  });
});

test('API exposes structured signals and supports status filtering', async () => {
  const repository = await createRuntimeRepository(fixtureConfiguration);
  await withServer(repository, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/signals?limit=10`);
    assert.equal(response.status, 200);
    const signals = await response.json() as Array<{ id: string; instrument: string; lifecycleStatus: string; revisions: unknown[] }>;
    assert.ok(signals.length >= 1);
    const first = signals[0];
    assert.ok(first.id);
    assert.ok(first.lifecycleStatus);

    const detailRes = await fetch(`${baseUrl}/api/signals/${first.id}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json() as { id: string };
    assert.equal(detail.id, first.id);

    const notFound = await fetch(`${baseUrl}/api/signals/non-existent-uuid`);
    assert.equal(notFound.status, 404);
  });
});

test('API exposes simulation instruments and evaluates risk policy via POST', async () => {
  const repository = await createRuntimeRepository(fixtureConfiguration);
  await withServer(repository, async (baseUrl) => {
    // 1. GET /api/simulation/instruments
    const instRes = await fetch(`${baseUrl}/api/simulation/instruments`);
    assert.equal(instRes.status, 200);
    const instruments = await instRes.json() as Record<string, { symbol: string; contractSize: number }>;
    assert.ok(instruments.XAUUSD);
    assert.equal(instruments.XAUUSD.contractSize, 100);

    // 2. POST /api/simulation/evaluate (valid)
    const validEval = await fetch(`${baseUrl}/api/simulation/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instrument: 'XAUUSD',
        direction: 'BUY',
        entrySpecification: { type: 'MARKET', price: '2340.00' },
        stopLoss: '2330.00',
        accountConfig: {
          accountId: 'sim-01',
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
        marketContext: {
          currentSpreadPips: 1.2,
        },
      }),
    });
    assert.equal(validEval.status, 200);
    const result = await validEval.json() as { decision: string; hypotheticalPositionSizeLots: number; cashRiskAtStake: number };
    assert.equal(result.decision, 'ACCEPTED');
    assert.equal(result.hypotheticalPositionSizeLots, 0.1);
    assert.equal(result.cashRiskAtStake, 100);

    // 3. POST /api/simulation/evaluate (invalid payload - 400 Bad Request)
    const invalidEval = await fetch(`${baseUrl}/api/simulation/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instrument: 'XAUUSD' }), // missing required fields
    });
    assert.equal(invalidEval.status, 400);
  });
});

