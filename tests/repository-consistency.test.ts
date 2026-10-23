import test from 'node:test';
import assert from 'node:assert/strict';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import type { TelegramMessageEvent } from '../packages/contracts/src/telegram.js';

test('FixtureObservatoryRepository handles out-of-order edits without state regression', async () => {
  const repo = new FixtureObservatoryRepository();
  const source = { telegramChatId: '10001', displayTitle: 'Channel 1', enabled: true };
  await repo.upsertSource(source);

  // 1. Initial message at 10:00
  const initial: TelegramMessageEvent = {
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '1',
    text: 'BUY XAUUSD 2340 SL 2330 TP 2360',
    messageAt: '2026-10-22T10:00:00.000Z',
  };
  const initResult = await repo.ingest(initial);
  assert.equal(initResult?.operation, 'inserted');

  // 2. Newer edit at 10:10
  const editNewer: TelegramMessageEvent = {
    kind: 'edit',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '1',
    text: 'BUY XAUUSD 2340 SL 2335 TP 2360',
    messageAt: '2026-10-22T10:00:00.000Z',
    editedAt: '2026-10-22T10:10:00.000Z',
  };
  const editResult = await repo.ingest(editNewer);
  assert.equal(editResult?.operation, 'edited');
  assert.equal(editResult?.message.content, 'BUY XAUUSD 2340 SL 2335 TP 2360');

  // 3. Stale out-of-order edit at 10:05 (arrived late)
  const editStale: TelegramMessageEvent = {
    kind: 'edit',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '1',
    text: 'BUY XAUUSD 2340 SL 2332 TP 2360',
    messageAt: '2026-10-22T10:00:00.000Z',
    editedAt: '2026-10-22T10:05:00.000Z',
  };
  const staleResult = await repo.ingest(editStale);
  assert.equal(staleResult?.operation, 'duplicate');

  // Verify the latest state was preserved, not regressed
  const messages = await repo.listMessages(5);
  assert.equal(messages[0].content, 'BUY XAUUSD 2340 SL 2335 TP 2360');
  const signals = await repo.listSignals(5);
  assert.equal(signals[0].stopLoss, '2335');
});

test('FixtureObservatoryRepository flags ambiguous update when multiple same-instrument active signals exist without reply-to', async () => {
  const repo = new FixtureObservatoryRepository();
  const source = { telegramChatId: '10002', displayTitle: 'Channel 2', enabled: true };
  await repo.upsertSource(source);

  // Signal 1
  await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '10',
    text: 'BUY NOW XAUUSD 2340 SL 2330 TP 2360',
    messageAt: '2026-10-22T10:00:00.000Z',
  });

  // Signal 2
  await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '20',
    text: 'BUY NOW XAUUSD 2345 SL 2335 TP 2370',
    messageAt: '2026-10-22T10:05:00.000Z',
  });

  // Action update without reply-to: CLOSE NOW
  const actionRes = await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '30',
    text: 'CLOSE NOW',
    messageAt: '2026-10-22T10:15:00.000Z',
  });

  // Operation inserted for message, but no signal was closed
  assert.equal(actionRes?.operation, 'inserted');
  assert.equal(actionRes?.signal, undefined);

  // Both signals must still be ACTIVE
  const signals = await repo.listSignals(5);
  assert.equal(signals.length, 2);
  assert.equal(signals[0].lifecycleStatus, 'ACTIVE');
  assert.equal(signals[1].lifecycleStatus, 'ACTIVE');
});

test('FixtureObservatoryRepository rejects actions on terminal signals', async () => {
  const repo = new FixtureObservatoryRepository();
  const source = { telegramChatId: '10003', displayTitle: 'Channel 3', enabled: true };
  await repo.upsertSource(source);

  // 1. Initial signal
  await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '50',
    text: 'BUY LIMIT EURUSD @ 1.0500 SL 1.0450 TP 1.0600',
    messageAt: '2026-10-22T10:00:00.000Z',
  });

  // 2. Cancel order
  const cancelRes = await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '51',
    replyToTelegramMessageId: '50',
    text: 'CANCEL PENDING ORDER',
    messageAt: '2026-10-22T10:05:00.000Z',
  });
  assert.equal(cancelRes?.signal?.lifecycleStatus, 'CANCELLED');

  // 3. Attempt to close an already cancelled signal
  const closeAttempt = await repo.ingest({
    kind: 'new',
    sourceTelegramChatId: source.telegramChatId,
    telegramMessageId: '52',
    replyToTelegramMessageId: '50',
    text: 'CLOSE NOW',
    messageAt: '2026-10-22T10:10:00.000Z',
  });
  // Should not mutate signal, should return undefined signal on result
  assert.equal(closeAttempt?.signal, undefined);

  const signal = await repo.getSignal(cancelRes!.signal!.id);
  assert.equal(signal?.lifecycleStatus, 'CANCELLED');
  assert.equal(signal?.version, 2); // Version remains 2, not incremented by invalid action
});
