import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createObservatoryApi, createRuntimeRepository } from '../services/api/src/server.js';
import type { ObservatoryRepository } from '../services/telegram-listener/src/repository.js';

const fixtureConfiguration = { PIPSYNC_MODE: 'fixture' as const, API_HOST: '127.0.0.1', API_PORT: 3001 };

async function withServer(repository: ObservatoryRepository, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createObservatoryApi(fixtureConfiguration, repository);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await repository.close(); }
}

test('fixture runtime makes replayed synthetic observations visible through the API', async () => {
  const repository = await createRuntimeRepository(fixtureConfiguration);
  await withServer(repository, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/messages?limit=1`);
    const messages = await response.json() as Array<{ telegramMessageId: string; signal: { instrument?: string } }>;
    assert.equal(response.status, 200);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].telegramMessageId, '1');
    assert.equal(messages[0].signal.instrument, 'XAUUSD');
  });
});

test('API validates message query parameters and masks storage errors', async () => {
  const unavailableRepository: ObservatoryRepository = {
    upsertSource: async () => { throw new Error('not used'); }, ingest: async () => undefined,
    listMessages: async () => { throw new Error('postgres://secret@host/private'); }, health: async () => false, close: async () => undefined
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
    listMessages: async (limit) => { requestedLimit = limit; return []; }, health: async () => true, close: async () => undefined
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
    listMessages: async () => [], health: async () => { throw new Error('postgres://secret@host/private'); }, close: async () => undefined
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
