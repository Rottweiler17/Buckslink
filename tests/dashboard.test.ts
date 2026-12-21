import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createObservatoryApi, createRuntimeRepository } from '../services/api/src/server.js';
import type { ObservatoryRepository } from '../services/telegram-listener/src/repository.js';

const fixtureConfig = {
  PIPSYNC_MODE: 'fixture' as const,
  API_HOST: '127.0.0.1',
  API_PORT: 3001,
  AUTH_SECRET: 'buckslink-dev-auth-secret-do-not-use-in-production-without-env',
  AUTH_ENFORCED: false,
};

async function withApiServer(repository: ObservatoryRepository, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createObservatoryApi(fixtureConfig, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await repository.close();
  }
}

test('dashboard API contract: health endpoint returns truthful service and fixture states', async () => {
  const repository = await createRuntimeRepository(fixtureConfig);
  await withApiServer(repository, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const health = await res.json() as { status: string; mode: string; telegram: string; storage: string };
    assert.equal(health.status, 'ok');
    assert.equal(health.mode, 'fixture');
    assert.equal(health.telegram, 'not-connected');
    assert.equal(health.storage, 'ready');
  });
});

test('dashboard API contract: handles degraded storage with graceful 503 response', async () => {
  const failingRepo: ObservatoryRepository = {
    upsertSource: async () => { throw new Error('storage offline'); },
    ingest: async () => undefined,
    listMessages: async () => { throw new Error('database connection refused'); },
    listSignals: async () => { throw new Error('database connection refused'); },
    getSignal: async () => { throw new Error('database connection refused'); },
    health: async () => false,
    close: async () => undefined,
  };

  await withApiServer(failingRepo, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 503);
    const health = await res.json() as { status: string; storage: string; telegram: string };
    assert.equal(health.status, 'degraded');
    assert.equal(health.storage, 'unavailable');
    assert.equal(health.telegram, 'unknown', 'ingestion state cannot be read while storage is down');

    const msgRes = await fetch(`${baseUrl}/api/messages`);
    assert.equal(msgRes.status, 503);
    const body = await msgRes.json() as { error: string };
    assert.equal(body.error, 'storage unavailable');
  });
});

test('dashboard API contract: message timeline preserves evidence, revisions, and labels missing fields', async () => {
  const repository = await createRuntimeRepository(fixtureConfig);
  await withApiServer(repository, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/messages?limit=10`);
    assert.equal(res.status, 200);
    const messages = await res.json() as Array<{
      telegramMessageId: string;
      content: string;
      editedAt?: string;
      signal: {
        classification: string;
        instrument?: string;
        direction?: string;
        entry: { type: string; price?: string };
        stopLoss?: string;
        takeProfits: string[];
        warnings: string[];
        parsingMethod: string;
        evidence: { telegramMessageId: string; spans: string[] };
      };
    }>;

    assert.ok(messages.length >= 1);
    const first = messages.find((m) => m.telegramMessageId === '1')!;
    assert.ok(first);
    assert.equal(first.telegramMessageId, '1');
    assert.ok(first.content.includes('SELL XAUUSD'));
    assert.equal(first.signal.instrument, 'XAUUSD');
    assert.equal(first.signal.direction, 'SELL');
    assert.equal(first.signal.entry.price, '4185');
    assert.equal(first.signal.stopLoss, '4193');
    assert.deepEqual(first.signal.takeProfits, ['4178']);
    assert.equal(first.signal.parsingMethod, 'deterministic-v1');
    // "@ price" without order-type wording is AT_PRICE: the channel's entry style decides (no warning).
    assert.equal((first.signal.entry as { type: string }).type, 'AT_PRICE');
    assert.deepEqual(first.signal.warnings, []);
    const resolution = (first as unknown as { entryResolution?: { orderType: string; style: string; rule: string } }).entryResolution;
    assert.equal(resolution?.style, 'PRICE_RELATIVE');
    assert.equal(resolution?.orderType, 'UNRESOLVED', 'no live price feed: rule in words only');
    assert.match(resolution?.rule ?? '', /SELL LIMIT at 4185/);
    assert.ok(first.signal.evidence.spans.length >= 2);
  });
});

test('dashboard API contract: source allowlist validation and upsert', async () => {
  const repository = await createRuntimeRepository(fixtureConfig);
  await withApiServer(repository, async (baseUrl) => {
    const putRes = await fetch(`${baseUrl}/api/sources`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        telegramChatId: '123456789',
        displayTitle: 'BucksLink VIP Test Source',
        enabled: true,
      }),
    });

    assert.equal(putRes.status, 200);
    const saved = await putRes.json() as { telegramChatId: string; displayTitle: string; enabled: boolean };
    assert.equal(saved.telegramChatId, '123456789');
    assert.equal(saved.displayTitle, 'BucksLink VIP Test Source');
    assert.equal(saved.enabled, true);
  });
});

test('dashboard API contract: CORS defaults to the local dashboard origin, never a wildcard', async () => {
  const repository = await createRuntimeRepository(fixtureConfig);
  await withApiServer(repository, async (baseUrl) => {
    const preflight = await fetch(`${baseUrl}/api/messages`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3000' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    assert.ok(preflight.headers.get('access-control-allow-methods')?.includes('GET'));

    const foreign = await fetch(`${baseUrl}/health`, { headers: { origin: 'https://evil.example' } });
    assert.notEqual(foreign.headers.get('access-control-allow-origin'), '*');
    assert.notEqual(foreign.headers.get('access-control-allow-origin'), 'https://evil.example');
  });
});
