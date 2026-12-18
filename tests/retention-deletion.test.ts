import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { IngestionWorker, RETENTION_INTERVAL_MS } from '../services/telegram-listener/src/ingest-worker.js';
import { RETENTION_DAYS } from '../services/telegram-listener/src/repository.js';
import type { ITelegramUpdateSource, UpdateSourceHandlers } from '../services/telegram-listener/src/telegram-update-source.js';
import { SignalContextResolver } from '../services/signal-engine/src/context-resolver.js';
import type { StoredSignal } from '../packages/contracts/src/signal.js';

// Synthetic values only.
const WS = '00000000-0000-0000-0000-000000000001';
const CHANNEL = '-1009990000001';
const GROUP = '-9990003';
const TEXT_MARKER = 'RETENTION-TEXT-MARKER';
const T = '2026-12-18T10:00:00.000Z';

async function seeded(): Promise<FixtureObservatoryRepository> {
  const repo = new FixtureObservatoryRepository();
  await repo.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WS);
  await repo.upsertSource({ telegramChatId: GROUP, displayTitle: 'Synthetic group', enabled: true }, WS);
  await repo.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: `SELL XAUUSD @ 4185\nSL 4193 ${TEXT_MARKER}`, messageAt: T }, WS);
  await repo.ingest({ kind: 'edit', sourceTelegramChatId: CHANNEL, telegramMessageId: '1', text: `SELL XAUUSD @ 4185\nSL 4193\nTP1 4178 ${TEXT_MARKER}`, messageAt: T, editedAt: '2026-12-18T10:01:00.000Z' }, WS);
  await repo.ingest({ kind: 'new', sourceTelegramChatId: GROUP, telegramMessageId: '5', text: `BUY EURUSD 1.0800 SL 1.0750 ${TEXT_MARKER}`, messageAt: T }, WS);
  return repo;
}

test('deletion: channel message is purged immediately and its signal becomes SOURCE_DELETED', async () => {
  const repo = await seeded();
  const result = await repo.applySourceDeletion(WS, { sourceTelegramChatId: CHANNEL, telegramMessageIds: ['1'] });
  assert.deepEqual(result, { messagesPurged: 1, signalsMarkedDeleted: 1 });

  const messages = await repo.listMessages(10, WS);
  const deleted = messages.find((m) => m.telegramMessageId === '1')!;
  assert.equal(deleted.content, undefined);
  assert.ok(deleted.deletedAtSource && deleted.contentPurgedAt);
  const signals = await repo.listSignals(10, WS);
  const xau = signals.find((s) => s.instrument === 'XAUUSD')!;
  assert.equal(xau.lifecycleStatus, 'SOURCE_DELETED');
  assert.ok(xau.revisions!.every((r) => r.structuredInterpretation.evidence.spans.length === 0), 'evidence spans erased');

  // The other chat's text is untouched; no text from the deleted message remains anywhere.
  const serialized = JSON.stringify({ messages: messages.filter((m) => m.telegramMessageId === '1'), signal: xau });
  assert.ok(!serialized.includes(TEXT_MARKER));
  assert.ok(messages.find((m) => m.telegramMessageId === '5')!.content?.includes(TEXT_MARKER));
});

test('deletion: basic-group deletions (no chat) match group sources only; other workspaces untouched', async () => {
  const repo = await seeded();
  // Message ID 1 exists in the CHANNEL only: a chat-less (basic-group) deletion must not touch it.
  assert.deepEqual(await repo.applySourceDeletion(WS, { telegramMessageIds: ['1'] }), { messagesPurged: 0, signalsMarkedDeleted: 0 });
  assert.deepEqual(await repo.applySourceDeletion(WS, { telegramMessageIds: ['5'] }), { messagesPurged: 1, signalsMarkedDeleted: 1 });
  assert.deepEqual(await repo.applySourceDeletion('00000000-0000-0000-0000-00000000ffff', { sourceTelegramChatId: CHANNEL, telegramMessageIds: ['1'] }), { messagesPurged: 0, signalsMarkedDeleted: 0 });
  assert.deepEqual(await repo.applySourceDeletion(WS, { sourceTelegramChatId: CHANNEL, telegramMessageIds: ['42'] }), { messagesPurged: 0, signalsMarkedDeleted: 0 });
});

test('resolver: follow-up actions on a SOURCE_DELETED signal are refused as terminal', () => {
  const resolver = new SignalContextResolver();
  const deletedSignal: StoredSignal = {
    id: 'sig-1', sourceId: 'src-1', rootMessageId: 'msg-1', rootTelegramMessageId: '1', instrument: 'XAUUSD', direction: 'SELL',
    entrySpecification: { type: 'MARKET', price: '4185' }, takeProfitLevels: [], lifecycleStatus: 'SOURCE_DELETED', version: 1,
    lastActionType: 'ENTRY', createdAt: T, updatedAt: T, relatedMessageIds: ['1'],
  };
  const result = resolver.resolveMessage({ sourceId: 'src-1', telegramMessageId: '2', replyToTelegramMessageId: '1', content: 'CLOSE NOW', messageAt: T }, [deletedSignal]);
  assert.notEqual(result.signal?.lifecycleStatus, 'CLOSED');
  assert.equal(result.action, 'ambiguous');
});

test('retention: nothing is removed inside the 90-day window', async () => {
  const repo = await seeded();
  const result = await repo.runRetention({ now: new Date(), retentionDays: RETENTION_DAYS });
  assert.deepEqual(result, { signalsDeleted: 0, signalRevisionsDeleted: 0, messagesDeleted: 0, messagesTombstoned: 0, gapsDeleted: 0 });
  assert.equal((await repo.listMessages(10, WS)).length, 2);
});

test('retention: after 90 days signals and messages are deleted; dry run changes nothing', async () => {
  const repo = await seeded();
  repo.backdateForTests(RETENTION_DAYS + 1);
  const dry = await repo.runRetention({ now: new Date(), retentionDays: RETENTION_DAYS, dryRun: true });
  assert.equal(dry.signalsDeleted, 2);
  assert.equal(dry.messagesDeleted, 2);
  assert.equal((await repo.listMessages(10, WS)).length, 2, 'dry run leaves data');

  const real = await repo.runRetention({ now: new Date(), retentionDays: RETENTION_DAYS });
  assert.deepEqual(real, dry);
  assert.equal((await repo.listMessages(10, WS)).length, 0);
  assert.equal((await repo.listSignals(10, WS)).length, 0);
});

test('retention: an expired message still used by a recently updated signal becomes a tombstone', async () => {
  const repo = await seeded();
  repo.backdateForTests(RETENTION_DAYS + 1);
  // A fresh follow-up keeps the XAUUSD signal alive (updated now); its expired root message must be
  // tombstoned (text erased) rather than deleted.
  await repo.ingest({ kind: 'new', sourceTelegramChatId: CHANNEL, telegramMessageId: '2', replyToTelegramMessageId: '1', text: 'MOVE SL TO 4190', messageAt: new Date().toISOString() }, WS);
  const result = await repo.runRetention({ now: new Date(), retentionDays: RETENTION_DAYS });
  assert.equal(result.messagesTombstoned, 1);
  const root = (await repo.listMessages(10, WS)).find((m) => m.telegramMessageId === '1')!;
  assert.equal(root.content, undefined);
  assert.ok(root.contentPurgedAt);
  assert.equal(root.deletedAtSource, undefined, 'expired, not deleted at source');
  const xau = (await repo.listSignals(10, WS)).find((s) => s.instrument === 'XAUUSD')!;
  assert.ok(!JSON.stringify(xau).includes(TEXT_MARKER), 'no expired text left in the live signal');
});

// ------------------------------ worker integration ------------------------------

class MockSource implements ITelegramUpdateSource {
  handlers?: UpdateSourceHandlers;
  async start(_s: string, handlers: UpdateSourceHandlers): Promise<void> { void _s; this.handlers = handlers; }
  isConnected(): boolean { return true; }
  async stop(): Promise<void> {}
}

test('worker: Telegram deletions are applied, and retention runs at start-up then every 24 hours', async () => {
  const repo = await seeded();
  const crypto = new TelegramSessionCrypto('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  await repo.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: crypto.encrypt('synthetic', WS) });
  const sources: MockSource[] = [];
  const logs: Array<{ event: string; fields?: Record<string, string | number | boolean> }> = [];
  const clock = { now: Date.now() };
  const worker = new IngestionWorker({
    repository: repo, sessionCrypto: crypto,
    createUpdateSource: () => { const s = new MockSource(); sources.push(s); return s; },
    now: () => clock.now, random: () => 1, log: (event, fields) => logs.push({ event, fields }),
  });

  await worker.reconcile();
  assert.equal(logs.filter((l) => l.event === 'retention.completed').length, 1, 'retention ran at start-up');

  sources[0].handlers!.onUpdate({ type: 'delete', chatId: CHANNEL, messageIds: [1] });
  await worker.drain();
  const stats = worker.status(WS)!.stats;
  assert.equal(stats.deletesApplied, 1);
  assert.equal(stats.messagesPurgedByDeletion, 1);
  assert.equal(stats.signalsMarkedDeleted, 1);
  assert.equal((await repo.listSignals(10, WS)).find((s) => s.instrument === 'XAUUSD')?.lifecycleStatus, 'SOURCE_DELETED');

  await worker.reconcile();
  assert.equal(logs.filter((l) => l.event === 'retention.completed').length, 1, 'not again within 24 h');
  clock.now += RETENTION_INTERVAL_MS;
  await worker.reconcile();
  assert.equal(logs.filter((l) => l.event === 'retention.completed').length, 2, 'runs again after 24 h');
  assert.ok(!JSON.stringify(logs).includes(TEXT_MARKER), 'logs carry counts only');
  await worker.stop();
});
