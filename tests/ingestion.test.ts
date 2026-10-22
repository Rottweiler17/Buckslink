import test from 'node:test';
import assert from 'node:assert/strict';
import { FixtureObservatory } from '../services/telegram-listener/src/ingestion.js';
import type { TelegramMessageEvent } from '../packages/contracts/src/telegram.js';

const message: TelegramMessageEvent = { kind: 'new', sourceTelegramChatId: '1', telegramMessageId: '1', text: 'BUY XAUUSD', messageAt: '2026-01-01T00:00:00.000Z' };
test('only accepts enabled allowlisted sources and deduplicates messages', () => {
  const store = new FixtureObservatory();
  assert.equal(store.ingest(message).reason, 'source-not-allowlisted');
  store.configureSource({ telegramChatId: '1', displayTitle: 'test', enabled: true });
  assert.equal(store.ingest(message).accepted, true);
  assert.equal(store.ingest(message).reason, 'duplicate');
  assert.equal(store.listMessages().length, 1);
});
test('edits revise an existing logical message', () => {
  const store = new FixtureObservatory(); store.configureSource({ telegramChatId: '1', displayTitle: 'test', enabled: true }); store.ingest(message);
  const result = store.ingest({ ...message, kind: 'edit', text: 'BUY XAUUSD SL 1', editedAt: '2026-01-01T00:01:00.000Z' });
  assert.equal(result.message?.revision, 2); assert.equal(store.listMessages().length, 1);
});
