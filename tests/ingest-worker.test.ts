import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { IngestionWorker, BACKOFF_MAX_MS } from '../services/telegram-listener/src/ingest-worker.js';
import type { RawTelegramUpdate } from '../services/telegram-listener/src/ingest-normalizer.js';
import {
  mapGramJsDeletion,
  mapGramJsMessage,
  type ITelegramUpdateSource,
  type UpdateSourceHandlers,
} from '../services/telegram-listener/src/telegram-update-source.js';

// Synthetic values only: no real Telegram session, account or chat.
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WS = '00000000-0000-0000-0000-000000000001';
const CHANNEL = '-1009990000001';
const LATER_CHANNEL = '-1009990000002';
const T0 = 1_797_000_000;

class MockUpdateSource implements ITelegramUpdateSource {
  handlers?: UpdateSourceHandlers;
  connected = false;
  stopped = false;
  startError?: Error;
  sessionSeen?: string;

  async start(sessionString: string, handlers: UpdateSourceHandlers): Promise<void> {
    this.sessionSeen = sessionString;
    if (this.startError) throw this.startError;
    this.handlers = handlers;
    this.connected = true;
  }
  isConnected(): boolean { return this.connected; }
  async stop(): Promise<void> { this.stopped = true; this.connected = false; }
  emit(update: RawTelegramUpdate): void { this.handlers?.onUpdate(update); }
}

interface Harness {
  repository: FixtureObservatoryRepository;
  crypto: TelegramSessionCrypto;
  sources: MockUpdateSource[];
  worker: IngestionWorker;
  clock: { now: number };
  nextStartError: { error?: Error };
  logs: Array<{ event: string; fields?: Record<string, string | number | boolean> }>;
  makeWorker: () => IngestionWorker;
}

async function setup(): Promise<Harness> {
  const repository = new FixtureObservatoryRepository();
  const crypto = new TelegramSessionCrypto(TEST_KEY);
  await repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: crypto.encrypt('synthetic-session-1', WS) });
  await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WS);
  await repository.upsertSource({ telegramChatId: LATER_CHANNEL, displayTitle: 'Synthetic later channel', enabled: false }, WS);

  const sources: MockUpdateSource[] = [];
  const clock = { now: Date.now() };
  const nextStartError: { error?: Error } = {};
  const logs: Harness['logs'] = [];
  const makeWorker = () => new IngestionWorker({
    repository,
    sessionCrypto: crypto,
    createUpdateSource: () => {
      const source = new MockUpdateSource();
      if (nextStartError.error) { source.startError = nextStartError.error; nextStartError.error = undefined; }
      sources.push(source);
      return source;
    },
    now: () => clock.now,
    random: () => 1, // deterministic: jitter factor 1.0
    log: (event, fields) => logs.push({ event, fields }),
  });
  return { repository, crypto, sources, worker: makeWorker(), clock, nextStartError, logs, makeWorker };
}

const message = (overrides: Partial<Extract<RawTelegramUpdate, { type: 'new' | 'edit' }>> = {}): RawTelegramUpdate =>
  ({ type: 'new', chatId: CHANNEL, messageId: 1, date: T0, text: 'SELL XAUUSD @ 4185\nSL 4193\nTP1 4178', ...overrides } as RawTelegramUpdate);

test('worker: starts for a CONNECTED workspace with the decrypted session and reports RUNNING', async () => {
  const h = await setup();
  await h.worker.reconcile();
  assert.equal(h.sources.length, 1);
  assert.equal(h.sources[0].sessionSeen, 'synthetic-session-1');
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
  const conn = await h.repository.getConnection(WS);
  assert.equal(conn?.ingestStatus, 'RUNNING');
  assert.ok(conn?.ingestHeartbeatAt);
});

test('worker (C2): stores allowlisted messages with a checkpoint, drops everything else', async () => {
  const h = await setup();
  await h.worker.reconcile();
  const src = h.sources[0];
  src.emit(message());
  src.emit(message({ type: 'edit', editDate: T0 + 60, text: 'SELL XAUUSD @ 4185\nSL 4193\nTP1 4178\nTP2 4170' }));
  src.emit(message({ chatId: '-1001111111111', messageId: 7, text: 'BUY EURUSD' }));   // not allowlisted
  src.emit(message({ chatId: LATER_CHANNEL, messageId: 8, text: 'BUY GBPUSD' }));      // allowlisted but disabled
  src.emit(message({ messageId: 9, text: undefined, mediaKind: 'photo' }));             // media only
  src.emit({ type: 'delete', chatId: CHANNEL, messageIds: [99] });                       // deletion of an unknown message: no-op
  await h.worker.drain();

  const status = h.worker.status(WS)!;
  assert.equal(status.stats.received, 6);
  assert.equal(status.stats.stored, 2);
  assert.equal(status.stats.deletesApplied, 1);
  assert.equal(status.stats.messagesPurgedByDeletion, 0);
  assert.equal(status.stats.drops.NOT_ALLOWLISTED, 2);
  assert.equal(status.stats.drops.NO_TEXT, 1);

  const messages = await h.repository.listMessages(10, WS);
  assert.equal(messages.length, 1);
  assert.ok(!JSON.stringify(messages).includes('EURUSD'), 'non-allowlisted content never stored');
  const signals = await h.repository.listSignals(10, WS);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].instrument, 'XAUUSD');

  const source = await h.repository.getSource(CHANNEL, WS);
  assert.equal(h.repository.ingestCheckpoints.get(source!.id)?.lastMessageId, '1');
});

test('worker: allowlist changes are picked up on the next tick', async () => {
  const h = await setup();
  await h.worker.reconcile();
  h.sources[0].emit(message({ chatId: LATER_CHANNEL, messageId: 20, text: 'BUY GBPUSD 1.2700 SL 1.2650' }));
  await h.worker.drain();
  assert.equal(h.worker.status(WS)!.stats.stored, 0);

  await h.repository.upsertSource({ telegramChatId: LATER_CHANNEL, displayTitle: 'Synthetic later channel', enabled: true }, WS);
  await h.worker.reconcile();
  h.sources[0].emit(message({ chatId: LATER_CHANNEL, messageId: 21, text: 'BUY GBPUSD 1.2700 SL 1.2650' }));
  await h.worker.drain();
  assert.equal(h.worker.status(WS)!.stats.stored, 1);
});

test('worker: disconnect in the dashboard stops listening and releases the lock', async () => {
  const h = await setup();
  await h.worker.reconcile();
  await h.repository.disconnectTelegram(WS);
  await h.worker.reconcile();
  assert.equal(h.sources[0].stopped, true);
  assert.equal(h.worker.status(WS), undefined);
  const release = await h.repository.tryAcquireIngestLock(WS);
  assert.ok(release, 'lock was released');
  await release!();
});

test('worker: a second worker cannot take a workspace that is already owned', async () => {
  const h = await setup();
  await h.worker.reconcile();
  const second = h.makeWorker();
  await second.reconcile();
  assert.equal(second.status(WS), undefined);
  assert.equal(h.sources.length, 1, 'second worker never opened a Telegram connection');
  assert.ok(h.logs.some((l) => l.event === 'ingest.lock_held_elsewhere'));
});

test('worker: a revoked session is fatal (no retries) until the account is reconnected', async () => {
  const h = await setup();
  await h.worker.reconcile();
  h.sources[0].handlers!.onError(Object.assign(new Error('401: AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' }));
  await setImmediate();
  assert.equal(h.worker.status(WS)?.status, 'ERROR');
  assert.equal(h.worker.status(WS)?.errorCode, 'AUTH_KEY_UNREGISTERED');

  h.clock.now += BACKOFF_MAX_MS * 2;
  await h.worker.reconcile();
  assert.equal(h.sources.length, 1, 'no retry on a fatal session error');
  assert.equal((await h.repository.getConnection(WS))?.ingestErrorCode, 'AUTH_KEY_UNREGISTERED');

  // Reconnecting the account stores a new session: the worker restarts with it.
  await h.repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: h.crypto.encrypt('synthetic-session-2', WS) });
  await h.worker.reconcile();
  assert.equal(h.sources.length, 2);
  assert.equal(h.sources[1].sessionSeen, 'synthetic-session-2');
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
});

test('worker (C7): transient failures back off exponentially and honour FLOOD_WAIT', async () => {
  const h = await setup();
  h.nextStartError.error = new Error('ECONNRESET');
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'BACKOFF');

  // Not yet time to retry.
  await h.worker.reconcile();
  assert.equal(h.sources.length, 1);

  h.clock.now += 1_000;
  h.nextStartError.error = Object.assign(new Error('420: FLOOD_WAIT_120'), { errorMessage: 'FLOOD_WAIT_120' });
  await h.worker.reconcile();
  assert.equal(h.sources.length, 2);
  assert.equal(h.worker.status(WS)?.errorCode, 'FLOOD_WAIT_120');

  h.clock.now += 119_000;
  await h.worker.reconcile();
  assert.equal(h.sources.length, 2, 'waited for the full FLOOD_WAIT period');

  h.clock.now += 2_000;
  await h.worker.reconcile();
  assert.equal(h.sources.length, 3);
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
  const backoffLog = h.logs.filter((l) => l.event === 'ingest.backoff');
  assert.equal(backoffLog[0].fields?.delayMs, 1_000);
  assert.ok(Number(backoffLog[1].fields?.delayMs) >= 120_000);
});

test('worker: a lost connection detected on tick triggers backoff and reconnect', async () => {
  const h = await setup();
  await h.worker.reconcile();
  h.sources[0].connected = false;
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'BACKOFF');
  assert.equal(h.worker.status(WS)?.errorCode, 'CONNECTION_LOST');
  h.clock.now += BACKOFF_MAX_MS;
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
});

test('worker: an undecryptable session is reported without contacting Telegram', async () => {
  const h = await setup();
  await h.repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: new TelegramSessionCrypto('f'.repeat(64)).encrypt('x', WS) });
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'ERROR');
  assert.equal(h.worker.status(WS)?.errorCode, 'SESSION_UNDECRYPTABLE');
  assert.equal(h.sources.length, 0);
});

test('worker: downtime after a previous run is recorded as a gap; a first run records none', async () => {
  const h = await setup();
  await h.worker.reconcile();
  assert.equal(h.repository.ingestGaps.length, 0, 'first run: no gap, no backfill');
  await h.worker.stop();
  assert.equal((await h.repository.getConnection(WS))?.ingestStatus, 'STOPPED');

  h.clock.now = Date.now() + 10 * 60_000; // restart 10 minutes later
  const restarted = h.makeWorker();
  await restarted.reconcile();
  assert.equal(h.repository.ingestGaps.length, 1, 'one gap per enabled source');
  assert.equal(h.repository.ingestGaps[0].reason, 'WORKER_STOPPED');
  await restarted.stop();
});

test('worker: graceful stop marks STOPPED and releases the lock', async () => {
  const h = await setup();
  await h.worker.reconcile();
  await h.worker.stop();
  assert.equal(h.sources[0].stopped, true);
  assert.equal((await h.repository.getConnection(WS))?.ingestStatus, 'STOPPED');
  const release = await h.repository.tryAcquireIngestLock(WS);
  assert.ok(release);
});

test('worker logs contain no message text', async () => {
  const h = await setup();
  await h.worker.reconcile();
  h.sources[0].emit(message({ text: 'SELL XAUUSD @ 4185 UNIQUE-LOG-MARKER' }));
  h.sources[0].emit(message({ chatId: '-1001111111111', messageId: 2, text: 'UNIQUE-LOG-MARKER-2' }));
  await h.worker.drain();
  await h.worker.stop();
  assert.ok(!JSON.stringify(h.logs).includes('UNIQUE-LOG-MARKER'));
});

// ------------------------------ GramJS mapping ------------------------------

test('mapGramJsMessage maps text, edits, replies and media kinds, and copies no sender data', () => {
  const big = { toString: () => CHANNEL };
  const mapped = mapGramJsMessage('new', {
    id: 5, date: T0, message: 'BUY XAUUSD', chatId: big, replyTo: { replyToMsgId: 4 },
    fromId: { userId: 777 }, postAuthor: 'Synthetic Author',
  } as never);
  assert.deepEqual(mapped, { type: 'new', chatId: CHANNEL, messageId: 5, date: T0, text: 'BUY XAUUSD', replyToMessageId: 4, isService: false });

  const edit = mapGramJsMessage('edit', { id: 5, date: T0, editDate: T0 + 30, message: 'x', chatId: big });
  assert.equal(edit?.editDate, T0 + 30);
  assert.equal(mapGramJsMessage('new', { id: 6, date: T0, message: '', chatId: big, media: { className: 'MessageMediaPhoto' } })?.mediaKind, 'photo');
  assert.equal(mapGramJsMessage('new', { id: 6, date: T0, message: 'x', chatId: big, media: { className: 'MessageMediaDocument', document: { mimeType: 'video/mp4' } } })?.mediaKind, 'video');
  assert.equal(mapGramJsMessage('new', { id: 6, date: T0, message: 'see link', chatId: big, media: { className: 'MessageMediaWebPage' } })?.mediaKind, undefined);
  assert.equal(mapGramJsMessage('new', { id: 6, date: T0, className: 'MessageService', action: {}, chatId: big })?.isService, true);
  assert.equal(mapGramJsMessage('new', { id: 6, date: T0, message: 'x', chatId: null }), undefined);
});

test('mapGramJsDeletion marks channel IDs; basic-group deletions have no chat', () => {
  assert.deepEqual(mapGramJsDeletion([3, 4], { channelId: { toString: () => '9990000001' } }), { type: 'delete', chatId: CHANNEL, messageIds: [3, 4] });
  assert.deepEqual(mapGramJsDeletion([9]), { type: 'delete', messageIds: [9] });
});

// ------------------------------ C3 / C6 guard ------------------------------

test('listen-only guard (C3, C6, C4): ingestion code references no forbidden Telegram API', async () => {
  const files = [
    'services/telegram-listener/src/telegram-update-source.ts',
    'services/telegram-listener/src/ingest-worker.ts',
    'services/telegram-listener/src/ingest-normalizer.ts',
    'services/telegram-listener/src/ingest-catchup.ts',
    'services/telegram-listener/src/connection-guard.ts',
    'services/telegram-listener/src/worker.ts',
  ];
  // Read receipts / online status / typing (C3); send, forward, react, join, leave, invite, delete (C6);
  // history fetching or bulk retrieval (C4).
  const forbidden = /\b(readHistory|ReadHistory|markAsRead|markRead|ReadMentions|ReadReactions|ReadMessageContents|updateStatus|UpdateStatus|setTyping|SetTyping|sendMessage|SendMessage|sendFile|SendMedia|forwardMessages|ForwardMessages|sendReaction|SendReaction|joinChannel|JoinChannel|leaveChannel|LeaveChannel|ImportChatInvite|deleteMessages|DeleteMessages|getMessages|iterMessages|GetHistory|GetMessages|SearchGlobal|catchUp|getDialogs|iterDialogs|GetDialogs|GetFullChannel|getParticipants|GetParticipants)\b/;
  for (const file of files) {
    const source = await readFile(resolve(process.cwd(), file), 'utf8');
    // Strip comments so the documentation of the ban itself does not trip the guard.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const match = code.match(forbidden);
    assert.equal(match, null, `${file} references forbidden API: ${match?.[0]}`);
  }
});

test('recovery guard (ADR-003 §5): update-state recovery calls appear only in the update source, and are capped', async () => {
  const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const recovery = /\b(GetDifference|GetChannelDifference|GetState)\b/;
  for (const file of ['ingest-worker.ts', 'ingest-normalizer.ts', 'ingest-catchup.ts', 'connection-guard.ts', 'worker.ts', 'retention.ts']) {
    const code = strip(await readFile(resolve(process.cwd(), 'services/telegram-listener/src', file), 'utf8'));
    assert.equal(code.match(recovery), null, `${file} must not call Telegram recovery APIs directly`);
  }
  const source = strip(await readFile(resolve(process.cwd(), 'services/telegram-listener/src/telegram-update-source.ts'), 'utf8'));
  // Every channel difference uses the capped page size; every account difference the server-side total cap.
  assert.equal((source.match(/new Api\.updates\.GetChannelDifference\(/g) ?? []).length, (source.match(/limit: CHANNEL_DIFFERENCE_PAGE_LIMIT/g) ?? []).length);
  assert.equal((source.match(/new Api\.updates\.GetDifference\(/g) ?? []).length, (source.match(/ptsTotalLimit: ACCOUNT_PTS_TOTAL_LIMIT/g) ?? []).length);
  const catchup = await import('../services/telegram-listener/src/ingest-catchup.js');
  assert.equal(catchup.CATCHUP_MAX_AGE_MS, 24 * 60 * 60_000);
  assert.equal(catchup.CATCHUP_MAX_PER_CHAT, 500);
  assert.ok(catchup.CHANNEL_DIFFERENCE_PAGE_LIMIT * catchup.CHANNEL_DIFFERENCE_MAX_PAGES <= catchup.CATCHUP_MAX_PER_CHAT);
});
