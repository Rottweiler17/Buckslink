import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Allowlist,
  DropCounters,
  MAX_TEXT_LENGTH,
  normalizeTelegramUpdate,
  toMarkedChatId,
  type RawMessageUpdate,
} from '../services/telegram-listener/src/ingest-normalizer.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { DEFAULT_WORKSPACE_ID } from '../services/telegram-listener/src/repository.js';

// Synthetic IDs and text only.
const CHANNEL = '-1009990000001';
const OTHER_CHANNEL = '-1009990000002';
const GROUP = '-9990003';
const allowlist = new Allowlist([
  { telegramChatId: CHANNEL, enabled: true },
  { telegramChatId: GROUP, enabled: true },
  { telegramChatId: OTHER_CHANNEL, enabled: false },
]);
const T0 = 1_797_000_000; // unix seconds, synthetic
const base: RawMessageUpdate = { type: 'new', chatId: CHANNEL, messageId: 42, date: T0, text: 'SELL XAUUSD @ 4185\nSL 4193\nTP1 4178' };

test('normalizer: allowlisted new message becomes a minimal TelegramMessageEvent', () => {
  const result = normalizeTelegramUpdate(base, allowlist);
  assert.equal(result.action, 'ingest');
  if (result.action !== 'ingest') return;
  assert.deepEqual(result.event, {
    kind: 'new',
    sourceTelegramChatId: CHANNEL,
    telegramMessageId: '42',
    text: base.text,
    messageAt: new Date(T0 * 1000).toISOString(),
    metadata: { origin: 'telegram' },
  });
});

test('normalizer (C2): non-allowlisted, disabled and invalid chats are dropped with no content', () => {
  for (const chatId of ['-1001111111111', OTHER_CHANNEL, '12345abc', '', '+-100']) {
    const result = normalizeTelegramUpdate({ ...base, chatId }, allowlist);
    assert.deepEqual(result, { action: 'drop', reason: 'NOT_ALLOWLISTED' }, chatId);
    assert.ok(!JSON.stringify(result).includes('XAUUSD'), 'a drop carries no message text');
  }
});

test('normalizer (C2): the allowlist is checked before the message is validated', () => {
  // A malformed message from a non-allowlisted chat must be reported as NOT_ALLOWLISTED, proving
  // nothing else about it was inspected.
  const result = normalizeTelegramUpdate({ ...base, chatId: '-1001111111111', messageId: -1, date: -5 }, allowlist);
  assert.deepEqual(result, { action: 'drop', reason: 'NOT_ALLOWLISTED' });
});

test('normalizer: edits carry editedAt; reply-to is preserved', () => {
  const result = normalizeTelegramUpdate({ ...base, type: 'edit', editDate: T0 + 60, replyToMessageId: '41' }, allowlist);
  assert.equal(result.action, 'ingest');
  if (result.action !== 'ingest') return;
  assert.equal(result.event.kind, 'edit');
  assert.equal(result.event.editedAt, new Date((T0 + 60) * 1000).toISOString());
  assert.equal(result.event.replyToTelegramMessageId, '41');
});

test('normalizer: service, media-only, empty and oversized messages are dropped', () => {
  assert.deepEqual(normalizeTelegramUpdate({ ...base, isService: true }, allowlist), { action: 'drop', reason: 'SERVICE_MESSAGE' });
  assert.deepEqual(normalizeTelegramUpdate({ ...base, text: undefined, mediaKind: 'photo' }, allowlist), { action: 'drop', reason: 'NO_TEXT' });
  assert.deepEqual(normalizeTelegramUpdate({ ...base, text: '   \n ' }, allowlist), { action: 'drop', reason: 'NO_TEXT' });
  assert.deepEqual(normalizeTelegramUpdate({ ...base, text: 'x'.repeat(MAX_TEXT_LENGTH + 1) }, allowlist), { action: 'drop', reason: 'TEXT_TOO_LONG' });
});

test('normalizer: media with a caption keeps the caption and only the media kind (no bytes or reference)', () => {
  const result = normalizeTelegramUpdate({ ...base, mediaKind: 'photo' }, allowlist);
  assert.equal(result.action, 'ingest');
  if (result.action !== 'ingest') return;
  assert.equal(result.event.text, undefined);
  assert.equal(result.event.caption, base.text);
  assert.deepEqual(result.event.media, { kind: 'photo', reference: 'not-stored' });
});

test('normalizer: malformed IDs and timestamps are dropped', () => {
  for (const bad of [
    { messageId: 0 }, { messageId: -3 }, { messageId: '4.5' }, { messageId: Number.MAX_SAFE_INTEGER + 2 },
    { date: 0 }, { date: -1 }, { date: 1.5 },
  ] as Array<Partial<RawMessageUpdate>>) {
    assert.deepEqual(normalizeTelegramUpdate({ ...base, ...bad }, allowlist), { action: 'drop', reason: 'MALFORMED' }, JSON.stringify(bad));
  }
  assert.deepEqual(normalizeTelegramUpdate({ ...base, type: 'edit', editDate: -1 }, allowlist), { action: 'drop', reason: 'MALFORMED' });
});

test('normalizer (R3, minimisation): unexpected fields such as sender data never reach the event', () => {
  const withSender = { ...base, senderId: '777', senderUsername: 'synthetic_sender', fromName: 'Synthetic Person' } as RawMessageUpdate;
  const result = normalizeTelegramUpdate(withSender, allowlist);
  assert.equal(result.action, 'ingest');
  const serialized = JSON.stringify(result);
  for (const leaked of ['777', 'synthetic_sender', 'Synthetic Person', 'sender']) {
    assert.ok(!serialized.includes(leaked), `event must not contain ${leaked}`);
  }
});

test('normalizer: deletions for allowlisted chats, basic-group deletions without chat, others dropped', () => {
  assert.deepEqual(
    normalizeTelegramUpdate({ type: 'delete', chatId: CHANNEL, messageIds: [5, '6', 5, -1] }, allowlist),
    { action: 'delete', event: { kind: 'delete', sourceTelegramChatId: CHANNEL, telegramMessageIds: ['5', '6'] } },
  );
  assert.deepEqual(
    normalizeTelegramUpdate({ type: 'delete', messageIds: [9] }, allowlist),
    { action: 'delete', event: { kind: 'delete', telegramMessageIds: ['9'] } },
  );
  assert.deepEqual(normalizeTelegramUpdate({ type: 'delete', chatId: '-1001111111111', messageIds: [5] }, allowlist), { action: 'drop', reason: 'NOT_ALLOWLISTED' });
  assert.deepEqual(normalizeTelegramUpdate({ type: 'delete', chatId: CHANNEL, messageIds: [] }, allowlist), { action: 'drop', reason: 'MALFORMED' });
});

test('toMarkedChatId matches the GramJS marked-ID format used by discovery', () => {
  assert.equal(toMarkedChatId({ channelId: 9990000001n }), '-1009990000001');
  assert.equal(toMarkedChatId({ chatId: 9990003 }), GROUP);
  assert.equal(toMarkedChatId({}), undefined);
});

test('DropCounters records counts only', () => {
  const counters = new DropCounters();
  counters.record(normalizeTelegramUpdate({ ...base, chatId: '-1001111111111' }, allowlist));
  counters.record(normalizeTelegramUpdate({ ...base, isService: true }, allowlist));
  counters.record(normalizeTelegramUpdate(base, allowlist));
  const snapshot = counters.snapshot();
  assert.equal(snapshot.NOT_ALLOWLISTED, 1);
  assert.equal(snapshot.SERVICE_MESSAGE, 1);
  assert.ok(!JSON.stringify(snapshot).includes('XAUUSD'));
});

test('normalizer output is accepted by the existing ingest pipeline and parsed into a signal', async () => {
  const repository = new FixtureObservatoryRepository();
  await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, DEFAULT_WORKSPACE_ID);
  const sources = await repository.listSources(100, DEFAULT_WORKSPACE_ID);
  const workspaceAllowlist = new Allowlist(sources);

  const first = normalizeTelegramUpdate(base, workspaceAllowlist);
  assert.equal(first.action, 'ingest');
  if (first.action !== 'ingest') return;
  const stored = await repository.ingest(first.event, DEFAULT_WORKSPACE_ID);
  assert.equal(stored?.operation, 'inserted');
  assert.equal(stored?.signal?.instrument, 'XAUUSD');
  assert.equal(stored?.signal?.direction, 'SELL');

  const edit = normalizeTelegramUpdate({ ...base, type: 'edit', editDate: T0 + 120, text: `${base.text}\nTP2 4170` }, workspaceAllowlist);
  assert.equal(edit.action, 'ingest');
  if (edit.action !== 'ingest') return;
  assert.equal((await repository.ingest(edit.event, DEFAULT_WORKSPACE_ID))?.operation, 'edited');
});
