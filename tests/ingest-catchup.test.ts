/**
 * Milestone 5B step 3b: bounded gap recovery (ADR-003 §5). Synthetic data only: no real Telegram
 * session, account, chat or message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { IngestionWorker, RESYNC_MIN_INTERVAL_MS } from '../services/telegram-listener/src/ingest-worker.js';
import { Allowlist, type RawTelegramUpdate } from '../services/telegram-listener/src/ingest-normalizer.js';
import {
  CATCHUP_MAX_PER_CHAT,
  SequenceTracker,
  boundCatchUp,
  type AccountUpdateState,
  type MissedUpdatesRequest,
  type MissedUpdatesResult,
} from '../services/telegram-listener/src/ingest-catchup.js';
import {
  mapDifferencePage,
  mapGramJsRawUpdate,
  type ITelegramUpdateSource,
  type UpdateSourceHandlers,
} from '../services/telegram-listener/src/telegram-update-source.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WS = '00000000-0000-0000-0000-000000000003';
const CHANNEL = '-1009990000001';
const GROUP = '-4440001';
const OTHER = '-1001111111111';
const HOUR = 3600;
const id = (value: string) => ({ toString: () => value });

const msg = (chatId: string, messageId: number, date: number, text = `SELL XAUUSD @ 4185\nSL 4193\nTP1 4178 #${messageId}`): RawTelegramUpdate =>
  ({ type: 'new', chatId, messageId, date, text });

// ------------------------------ boundCatchUp ------------------------------

test('boundCatchUp: keeps allowlisted messages within 24 h, skips older ones as a time-limit range', () => {
  const nowMs = 1_800_000_000_000;
  const now = nowMs / 1000;
  const allowlist = new Allowlist([{ telegramChatId: CHANNEL, enabled: true }]);
  const result = boundCatchUp([
    msg(CHANNEL, 1, now - 25 * HOUR),
    msg(CHANNEL, 2, now - 26 * HOUR),
    msg(CHANNEL, 3, now - HOUR),
    msg(OTHER, 4, now - HOUR),
    { type: 'edit', chatId: CHANNEL, messageId: 1, date: now - 25 * HOUR, editDate: now - 60, text: 'edited' },
    { type: 'edit', chatId: CHANNEL, messageId: 50, date: now - 2 * HOUR, editDate: now - 60, text: 'edit of an older stored message' },
    { type: 'delete', chatId: CHANNEL, messageIds: [2] },
    { type: 'delete', chatId: OTHER, messageIds: [9] },
    { type: 'delete', messageIds: [7] },
  ], { nowMs, allowlist });

  assert.deepEqual(result.keep.map((u) => `${u.type}:${'messageId' in u ? u.messageId : u.messageIds.join(',')}`), ['new:3', 'edit:50', 'delete:2', 'delete:7']);
  assert.equal(result.keptMessages, 1);
  assert.deepEqual(result.skipped, [{ chatId: CHANNEL, reason: 'CATCHUP_TIME_LIMIT', count: 2, fromDate: now - 26 * HOUR, toDate: now - 25 * HOUR }]);
  assert.ok(!JSON.stringify(result).includes(OTHER), 'non-allowlisted chats never appear, not even in gap ranges');
});

test('boundCatchUp: at most 500 new messages per chat, earliest first; the rest is a count-limit range', () => {
  const nowMs = 1_800_000_000_000;
  const now = nowMs / 1000;
  const allowlist = new Allowlist([{ telegramChatId: CHANNEL, enabled: true }, { telegramChatId: GROUP, enabled: true }]);
  const updates: RawTelegramUpdate[] = [];
  for (let i = 1; i <= CATCHUP_MAX_PER_CHAT + 20; i += 1) updates.push(msg(CHANNEL, i, now - 3 * HOUR + i));
  updates.push(msg(GROUP, 1, now - 60));
  updates.push({ type: 'edit', chatId: CHANNEL, messageId: CATCHUP_MAX_PER_CHAT + 5, date: now, editDate: now, text: 'x' });
  const result = boundCatchUp(updates, { nowMs, allowlist });

  const kept = result.keep.filter((u) => u.type === 'new' && u.chatId === CHANNEL);
  assert.equal(kept.length, CATCHUP_MAX_PER_CHAT);
  assert.equal((kept[0] as { messageId: number }).messageId, 1);
  assert.equal((kept.at(-1) as { messageId: number }).messageId, CATCHUP_MAX_PER_CHAT);
  assert.ok(result.keep.some((u) => u.type === 'new' && u.chatId === GROUP), 'the cap is per chat');
  assert.ok(!result.keep.some((u) => u.type === 'edit'), 'an edit of a skipped message is not applied');
  assert.deepEqual(result.skipped.map((r) => [r.chatId, r.reason, r.count]), [[CHANNEL, 'CATCHUP_COUNT_LIMIT', 20]]);
});

// ------------------------------ SequenceTracker ------------------------------

test('SequenceTracker: advances on contiguous pts, ignores replays, freezes on a hole', () => {
  const tracker = new SequenceTracker();
  const allow = (chatId: string) => chatId === CHANNEL;
  assert.equal(tracker.apply({ scope: 'account', pts: 11, ptsCount: 1 }, allow), 'already-applied', 'untracked before a position exists');
  tracker.reset({ pts: 10, qts: 0, date: 1000, seq: 1 }, new Map());
  tracker.takeDirty();

  assert.equal(tracker.apply({ scope: 'account', pts: 11, ptsCount: 1, date: 1010 }, allow), 'advanced');
  assert.equal(tracker.apply({ scope: 'account', pts: 11, ptsCount: 1 }, allow), 'already-applied');
  assert.equal(tracker.apply({ scope: 'account', pts: 15, ptsCount: 1 }, allow), 'gap');
  assert.equal(tracker.apply({ scope: 'account', pts: 16, ptsCount: 1 }, allow), 'gap', 'stays frozen after a hole');
  assert.equal(tracker.account?.pts, 11, 'the position never moves past the hole');
  assert.equal(tracker.account?.date, 1010);
  assert.ok(tracker.hasGap);

  assert.equal(tracker.apply({ scope: 'channel', chatId: CHANNEL, pts: 500, ptsCount: 1 }, allow), 'adopted');
  assert.equal(tracker.apply({ scope: 'channel', chatId: CHANNEL, pts: 502, ptsCount: 2 }, allow), 'advanced');
  assert.equal(tracker.apply({ scope: 'channel', chatId: CHANNEL, pts: 510, ptsCount: 1 }, allow), 'gap');
  assert.deepEqual(tracker.frozenChannels(), [CHANNEL]);
  assert.equal(tracker.apply({ scope: 'channel', chatId: OTHER, pts: 5, ptsCount: 1 }, allow), 'already-applied', 'other channels are not tracked');

  const dirty = tracker.takeDirty();
  assert.equal(dirty.account?.pts, 11);
  assert.deepEqual(dirty.channels, [{ chatId: CHANNEL, pts: 502 }]);
  assert.deepEqual(tracker.takeDirty(), { channels: [] });

  tracker.reset({ pts: 20, qts: 0, date: 2000, seq: 2 }, new Map([[CHANNEL, 520]]));
  assert.equal(tracker.hasGap, false, 'recovery clears holes');
});

// ------------------------------ raw update mapping ------------------------------

test('mapGramJsRawUpdate: messages, deletions and sequence marks; no sender fields', () => {
  const channelMessage = {
    className: 'UpdateNewChannelMessage', pts: 41, ptsCount: 1,
    message: { className: 'Message', id: 5, date: 1000, message: 'BUY EURUSD', peerId: { className: 'PeerChannel', channelId: id('9990000001') }, fromId: { userId: id('123') }, postAuthor: 'Someone' },
  };
  const mapped = mapGramJsRawUpdate(channelMessage as never);
  assert.deepEqual(mapped.update, { type: 'new', chatId: CHANNEL, messageId: 5, date: 1000, text: 'BUY EURUSD', isService: false });
  assert.deepEqual(mapped.sequence, { scope: 'channel', chatId: CHANNEL, pts: 41, ptsCount: 1 });
  assert.ok(!JSON.stringify(mapped).includes('123') && !JSON.stringify(mapped).includes('Someone'), 'no sender data');

  const groupDelete = mapGramJsRawUpdate({ className: 'UpdateDeleteMessages', messages: [3, 4], pts: 90, ptsCount: 2 });
  assert.deepEqual(groupDelete, { update: { type: 'delete', messageIds: [3, 4] }, sequence: { scope: 'account', pts: 90, ptsCount: 2 } });

  const channelDelete = mapGramJsRawUpdate({ className: 'UpdateDeleteChannelMessages', channelId: id('9990000001'), messages: [6], pts: 42, ptsCount: 1 });
  assert.deepEqual(channelDelete.update, { type: 'delete', chatId: CHANNEL, messageIds: [6] });
  assert.equal(channelDelete.sequence?.scope, 'channel');

  const shortPrivate = mapGramJsRawUpdate({ className: 'UpdateShortMessage', id: 8, date: 1000, message: 'private text', pts: 91, ptsCount: 1 } as never);
  assert.deepEqual(shortPrivate, { sequence: { scope: 'account', pts: 91, ptsCount: 1, date: 1000 } }, 'private chats: position only, never content');

  const shortGroup = mapGramJsRawUpdate({ className: 'UpdateShortChatMessage', id: 9, chatId: id('4440001'), date: 1001, message: 'SELL GBPUSD', pts: 92, ptsCount: 1 });
  assert.deepEqual(shortGroup.update, { type: 'new', chatId: GROUP, messageId: 9, date: 1001, text: 'SELL GBPUSD', isService: false });

  const readReceipt = mapGramJsRawUpdate({ className: 'UpdateReadHistoryInbox', pts: 93, ptsCount: 1 });
  assert.deepEqual(readReceipt, { sequence: { scope: 'account', pts: 93, ptsCount: 1 } }, 'non-message updates keep the position contiguous');

  assert.deepEqual(mapGramJsRawUpdate({ className: 'UpdateChannelTooLong', channelId: id('9990000001'), pts: 40 }), { channelTooLong: { chatId: CHANNEL, pts: 40 } });
  assert.deepEqual(mapGramJsRawUpdate({ className: 'UpdateUserStatus' }), {});
});

test('mapDifferencePage: new messages first, then other updates in order', () => {
  const page = mapDifferencePage(
    [{ className: 'Message', id: 1, date: 1000, message: 'a', peerId: { channelId: id('9990000001') } }, { className: 'MessageEmpty', id: 2, date: 0 }],
    [
      { className: 'UpdateEditChannelMessage', pts: 2, ptsCount: 1, message: { className: 'Message', id: 1, date: 1000, editDate: 1005, message: 'b', peerId: { channelId: id('9990000001') } } },
      { className: 'UpdateChannelTooLong', channelId: id('9990000002') },
    ],
  );
  assert.deepEqual(page.updates.map((u) => u.type), ['new', 'edit']);
  assert.deepEqual(page.channelTooLong, [{ chatId: '-1009990000002' }]);
});

// ------------------------------ worker recovery flow ------------------------------

class RecoveringSource implements ITelegramUpdateSource {
  handlers?: UpdateSourceHandlers;
  connected = false;
  stateCalls = 0;
  fetchRequests: MissedUpdatesRequest[] = [];
  currentState: AccountUpdateState;
  fetchImpl?: (request: MissedUpdatesRequest, source: RecoveringSource) => Promise<MissedUpdatesResult>;

  constructor(nowSec: number) {
    this.currentState = { pts: 100, qts: 0, date: nowSec, seq: 1 };
  }
  async start(_session: string, handlers: UpdateSourceHandlers): Promise<void> {
    this.handlers = handlers;
    this.connected = true;
  }
  isConnected(): boolean { return this.connected; }
  async stop(): Promise<void> { this.connected = false; }
  async getUpdateState(): Promise<AccountUpdateState> {
    this.stateCalls += 1;
    return { ...this.currentState };
  }
  async fetchMissedUpdates(request: MissedUpdatesRequest): Promise<MissedUpdatesResult> {
    this.fetchRequests.push(request);
    if (this.fetchImpl) return this.fetchImpl(request, this);
    return { updates: [], account: { ...this.currentState }, channelPts: new Map(request.channelPts), lost: [], requests: 1 };
  }
}

async function harness() {
  const repository = new FixtureObservatoryRepository();
  const crypto = new TelegramSessionCrypto(TEST_KEY);
  await repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: crypto.encrypt('synthetic-session', WS) });
  await repository.upsertSource({ telegramChatId: CHANNEL, displayTitle: 'Synthetic channel', enabled: true }, WS);
  await repository.upsertSource({ telegramChatId: GROUP, displayTitle: 'Synthetic group', enabled: true }, WS);
  const clock = { now: Date.now() };
  const sources: RecoveringSource[] = [];
  const logs: Array<{ event: string; fields?: Record<string, string | number | boolean> }> = [];
  let configure: ((source: RecoveringSource) => void) | undefined;
  const makeWorker = () => new IngestionWorker({
    repository,
    sessionCrypto: crypto,
    createUpdateSource: () => {
      const source = new RecoveringSource(Math.floor(clock.now / 1000));
      configure?.(source);
      sources.push(source);
      return source;
    },
    now: () => clock.now,
    random: () => 1,
    log: (event, fields) => logs.push({ event, fields }),
  });
  return { repository, clock, sources, logs, makeWorker, onSource: (fn: (source: RecoveringSource) => void) => { configure = fn; } };
}

test('recovery (C4): first start stores the current position and fetches nothing', async () => {
  const h = await harness();
  const worker = h.makeWorker();
  await worker.reconcile();
  assert.equal(worker.status(WS)?.status, 'RUNNING');
  assert.equal(h.sources[0].stateCalls, 1);
  assert.equal(h.sources[0].fetchRequests.length, 0, 'no backfill on first start');
  assert.equal(h.repository.ingestUpdateStates.get(WS)?.pts, 100);
  assert.equal(h.repository.ingestGaps.length, 0);
  await worker.stop();
});

test('recovery: after a restart, missed updates are fetched from the stored position and bounded', async () => {
  const h = await harness();
  const first = h.makeWorker();
  await first.reconcile();
  await first.stop();

  h.clock.now += 10 * 60_000; // ten minutes of downtime
  const nowSec = Math.floor(h.clock.now / 1000);
  h.onSource((source) => {
    source.fetchImpl = async (request, src) => {
      // A live update arrives while recovery is in flight: it must be processed after the recovered ones.
      src.handlers?.onUpdate(msg(CHANNEL, 30, nowSec - 1));
      return {
        updates: [msg(CHANNEL, 10, nowSec - 300), msg(CHANNEL, 11, nowSec - 30 * HOUR), msg(OTHER, 12, nowSec - 60), msg(GROUP, 13, nowSec - 120)],
        account: { pts: request.account.pts + 7, qts: 0, date: nowSec, seq: 3 },
        channelPts: new Map([[CHANNEL, 700]]),
        lost: [],
        requests: 2,
      };
    };
  });
  const second = h.makeWorker();
  await second.reconcile();
  await second.drain();

  const source = h.sources[1];
  assert.equal(source.fetchRequests.length, 1);
  assert.equal(source.fetchRequests[0].account.pts, 100, 'starts from the stored position');
  assert.deepEqual([...source.fetchRequests[0].allowlistedChannelIds], [CHANNEL], 'channel recovery only for allowlisted channels');
  assert.equal(source.stateCalls, 0);

  const stored = (await h.repository.listMessages(20, WS)).map((m) => Number(m.telegramMessageId)).sort((a, b) => a - b);
  assert.deepEqual(stored, [10, 13, 30], 'in-window messages and the held live update; nothing too old or non-allowlisted');
  const stats = second.status(WS)!.stats;
  assert.equal(stats.catchUpRecovered, 2);
  assert.equal(stats.catchUpSkipped, 1);
  assert.equal(second.status(WS)?.status, 'RUNNING');

  assert.equal(h.repository.ingestGaps.length, 1);
  assert.equal(h.repository.ingestGaps[0].reason, 'CATCHUP_TIME_LIMIT');
  assert.equal(h.repository.ingestGaps[0].skippedMessages, 1);
  assert.equal(h.repository.ingestUpdateStates.get(WS)?.pts, 107, 'position saved after processing');
  assert.deepEqual([...h.repository.ingestChannelPts.values()], [700]);

  const completed = h.logs.find((l) => l.event === 'ingest.catchup_completed');
  assert.equal(completed?.fields?.recovered, 2);
  assert.ok(!JSON.stringify(h.logs).includes('XAUUSD'), 'logs carry counts only, never message text');
  await second.stop();
});

test('recovery: downtime over 24 h fetches nothing and records a time-limit gap per enabled chat', async () => {
  const h = await harness();
  const first = h.makeWorker();
  await first.reconcile();
  await first.stop();
  await h.repository.saveIngestChannelPts([...(await h.repository.listSources(10, WS))].find((s) => s.telegramChatId === CHANNEL)!.id, 500);

  h.clock.now += 25 * 60 * 60_000;
  const second = h.makeWorker();
  await second.reconcile();
  const source = h.sources[1];
  assert.equal(source.fetchRequests.length, 0);
  assert.equal(source.stateCalls, 1, 'resumes from the current position');
  assert.deepEqual(h.repository.ingestGaps.map((g) => g.reason), ['CATCHUP_TIME_LIMIT', 'CATCHUP_TIME_LIMIT']);
  assert.equal(h.repository.ingestChannelPts.size, 0, 'stale channel positions are cleared');
  assert.equal(second.status(WS)?.status, 'RUNNING');
  await second.stop();
});

test('recovery: unrecoverable ranges reported by the source become UPDATE_STATE_LOST gaps', async () => {
  const h = await harness();
  const first = h.makeWorker();
  await first.reconcile();
  await first.stop();
  h.clock.now += 5 * 60_000;
  h.onSource((source) => {
    source.fetchImpl = async (request) => ({ updates: [], account: { ...request.account, pts: 900 }, channelPts: new Map(), lost: [{ chatId: CHANNEL, reason: 'UPDATE_STATE_LOST' }], requests: 2 });
  });
  const second = h.makeWorker();
  await second.reconcile();
  assert.equal(h.repository.ingestGaps.length, 1);
  assert.equal(h.repository.ingestGaps[0].reason, 'UPDATE_STATE_LOST');
  assert.equal(h.repository.ingestGaps[0].skippedMessages, undefined);
  await second.stop();
});

test('recovery: a FLOOD_WAIT during recovery backs off and keeps the stored position', async () => {
  const h = await harness();
  const first = h.makeWorker();
  await first.reconcile();
  await first.stop();
  h.clock.now += 5 * 60_000;
  h.onSource((source) => {
    source.fetchImpl = async () => { throw Object.assign(new Error('flood'), { errorMessage: 'FLOOD_WAIT_30' }); };
  });
  const second = h.makeWorker();
  await second.reconcile();
  const status = second.status(WS);
  assert.equal(status?.status, 'BACKOFF');
  assert.equal(status?.errorCode, 'FLOOD_WAIT_30');
  assert.equal(h.repository.ingestUpdateStates.get(WS)?.pts, 100, 'position not advanced: recovery retries from the same place');
  await second.stop();
});

test('recovery: a hole in the live sequence triggers a bounded resync, at most once per minute', async () => {
  const h = await harness();
  const worker = h.makeWorker();
  await worker.reconcile();
  const source = h.sources[0];
  source.handlers?.onSequence?.({ scope: 'channel', chatId: CHANNEL, pts: 300, ptsCount: 1 }); // adopt
  source.handlers?.onSequence?.({ scope: 'channel', chatId: CHANNEL, pts: 310, ptsCount: 1 }); // hole
  await worker.drain();
  assert.equal(worker.status(WS)?.stats.sequenceGaps, 1);

  await worker.reconcile(); // within a minute of the start-up recovery: no resync yet
  assert.equal(source.fetchRequests.length, 0);

  h.clock.now += RESYNC_MIN_INTERVAL_MS;
  await worker.reconcile();
  assert.equal(source.fetchRequests.length, 1);
  assert.deepEqual([...(source.fetchRequests[0].recheckChannelIds ?? [])], [CHANNEL]);
  assert.equal(source.fetchRequests[0].channelPts.get(CHANNEL), 300, 'resync starts before the hole');
  assert.equal(worker.status(WS)?.status, 'RUNNING');
  await worker.stop();
});

test('recovery: channels without a saved position are recovered from when listening stopped, or when they were enabled', async () => {
  const h = await harness();
  const LATER = '-1009990000002';
  const first = h.makeWorker();
  await first.reconcile();
  await first.stop();
  const stoppedAt = Math.floor(h.clock.now / 1000);
  const before = (await h.repository.listSources(100, WS)).find((s) => s.telegramChatId === CHANNEL)!;
  before.updatedAt = new Date((stoppedAt - HOUR) * 1000).toISOString();

  await h.repository.upsertSource({ telegramChatId: LATER, displayTitle: 'Enabled during downtime', enabled: true }, WS);
  const later = (await h.repository.listSources(100, WS)).find((s) => s.telegramChatId === LATER)!;
  later.updatedAt = new Date((stoppedAt + 300) * 1000).toISOString();
  h.clock.now += 9 * HOUR * 1000;
  h.onSource((source) => {
    source.fetchImpl = async (request) => ({ updates: [], account: request.account, channelPts: new Map(), lost: [{ chatId: LATER, reason: 'UPDATE_STATE_LOST' }], requests: 2 });
  });
  const second = h.makeWorker();
  await second.reconcile();
  const since = h.sources[1].fetchRequests[0].recoverSince!;
  assert.deepEqual([...since], [[CHANNEL, stoppedAt], [LATER, stoppedAt + 300]], 'groups need no channel position');
  assert.equal(h.repository.ingestGaps.length, 1);
  assert.equal(h.repository.ingestGaps[0].gapFrom, new Date((stoppedAt + 300) * 1000).toISOString());
  await second.stop();

  // Once a position is saved, it is used instead.
  const id = (await h.repository.listSources(100, WS)).find((s) => s.telegramChatId === CHANNEL)!.id;
  await h.repository.saveIngestChannelPts(id, 700);
  h.clock.now += HOUR * 1000;
  const third = h.makeWorker();
  await third.reconcile();
  assert.deepEqual([...h.sources[2].fetchRequests[0].recoverSince!.keys()], [LATER]);
  assert.equal(h.sources[2].fetchRequests[0].channelPts.get(CHANNEL), 700);
  await third.stop();
});
