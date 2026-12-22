/** Live-price entry decisions: decided once on arrival, interpretation only. Synthetic data; no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EntryStyle } from '../packages/contracts/src/signal.js';
import { LivePriceEntryDecider, MAX_SIGNAL_AGE_MS } from '../services/market-data/src/entry-decider.js';
import type { PriceFeed, PriceResult } from '../services/market-data/src/tiingo-price-feed.js';
import { describeStoredEntry } from '../services/signal-engine/src/entry-resolver.js';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { IngestionWorker } from '../services/telegram-listener/src/ingest-worker.js';
import type { ITelegramUpdateSource, UpdateSourceHandlers } from '../services/telegram-listener/src/telegram-update-source.js';

const NOW = Date.parse('2026-12-22T10:00:05Z');
const at = (msAgo = 5_000) => new Date(NOW - msAgo).toISOString();

class FakeFeed implements PriceFeed {
  asked: string[] = [];
  result: PriceResult | ((symbol: string) => Promise<PriceResult>);
  constructor(bid: number, ask: number) {
    this.result = { ok: true, quote: { symbol: 'X', bid, ask, mid: (bid + ask) / 2, quotedAt: at(1_000), ageMs: 1_000 } };
  }
  async getQuotes(symbols: readonly string[]): Promise<Map<string, PriceResult>> {
    this.asked.push(...symbols);
    const entries = await Promise.all(symbols.map(async (s) => [s, typeof this.result === 'function' ? await this.result(s) : this.result] as const));
    return new Map(entries);
  }
}

const ask = (feed: FakeFeed, over: object = {}) => new LivePriceEntryDecider(feed, 'fake', () => NOW).decide({
  instrument: 'CADJPY', direction: 'SELL', entry: { type: 'AT_PRICE', price: '108.250' }, style: 'PRICE_RELATIVE', messageAt: at(), ...over,
});

test('decider: the owner rule, both directions, compared with the side such an order trades at', async () => {
  assert.equal((await ask(new FakeFeed(108.2, 108.21)))?.orderType, 'LIMIT', 'SELL above the market');
  assert.equal((await ask(new FakeFeed(108.3, 108.31)))?.orderType, 'MARKET', 'SELL below the market');
  assert.equal((await ask(new FakeFeed(108.3, 108.31), { direction: 'BUY' }))?.orderType, 'LIMIT', 'BUY below the market');
  assert.equal((await ask(new FakeFeed(108.2, 108.21), { direction: 'BUY' }))?.orderType, 'MARKET', 'BUY above the market');
  // Entry between bid and ask: SELL uses the bid, BUY the ask.
  assert.equal((await ask(new FakeFeed(108.24, 108.26)))?.orderType, 'LIMIT');
  assert.equal((await ask(new FakeFeed(108.24, 108.26), { direction: 'BUY' }))?.orderType, 'LIMIT');
});

test('decider: the saved decision never contains the market price', async () => {
  const decision = await ask(new FakeFeed(108.2, 108.21));
  assert.deepEqual(decision, { orderType: 'LIMIT', style: 'PRICE_RELATIVE', decidedAt: new Date(NOW).toISOString(), provider: 'fake' });
});

test('decider: no price request for explicit wording, always-market channels or old signals', async () => {
  const feed = new FakeFeed(108.2, 108.21);
  for (const type of ['MARKET', 'LIMIT', 'STOP', 'RANGE', 'UNKNOWN']) assert.equal(await ask(feed, { entry: { type, price: '108.250' } }), undefined);
  assert.equal((await ask(feed, { style: 'ALWAYS_MARKET' }))?.orderType, 'MARKET');
  const old = await ask(feed, { messageAt: at(MAX_SIGNAL_AGE_MS + 1) });
  assert.deepEqual([old?.orderType, old?.reason], ['UNRESOLVED', 'SIGNAL_TOO_OLD']);
  assert.deepEqual(feed.asked, []);
});

test('decider: a missing price leaves the signal undecided with the reason; broker suffixes are removed', async () => {
  const feed = new FakeFeed(1, 1);
  feed.result = { ok: false, reason: 'STALE', ageMs: 9e6 };
  const decision = await ask(feed, { instrument: 'XAUUSD.M' });
  assert.deepEqual([decision?.orderType, decision?.reason], ['UNRESOLVED', 'STALE']);
  assert.deepEqual(feed.asked, ['XAUUSD']);
});

test('description: decided, undecided and never-asked signals read clearly', () => {
  const entry = { type: 'AT_PRICE' as const, price: '108.250' };
  const show = (decision?: object) => describeStoredEntry({ direction: 'SELL', entry: { ...entry, ...(decision ? { decision: { style: 'PRICE_RELATIVE', decidedAt: at(), ...decision } } : {}) } as never });
  assert.equal(show({ orderType: 'LIMIT' }).rule, 'The entry was above the market price when the signal arrived.');
  assert.match(show({ orderType: 'MARKET' }).rule, /^The entry was not above/);
  assert.match(show({ orderType: 'UNRESOLVED', reason: 'STALE' }).rule, /^Not decided: the live price was out of date .*\. Rule: SELL LIMIT/);
  assert.match(show().rule, /^Needs the current price/);
  assert.equal(show().decidedAt, undefined);
});

// ------------------------------ through the worker ------------------------------
const WS = '00000000-0000-0000-0000-000000000001';
const CHAT = '-1009990000001';

async function listen(feed: FakeFeed | undefined, style: EntryStyle = 'PRICE_RELATIVE') {
  const repository = new FixtureObservatoryRepository();
  const crypto = new TelegramSessionCrypto('0123456789abcdef'.repeat(4));
  await repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: crypto.encrypt('synthetic-session', WS) });
  await repository.upsertSource({ telegramChatId: CHAT, displayTitle: 'Synthetic', enabled: true }, WS);
  await repository.setSourceEntryStyle(WS, CHAT, style);
  let handlers!: UpdateSourceHandlers;
  const source: ITelegramUpdateSource = { start: async (_, h) => { handlers = h; }, isConnected: () => true, stop: async () => {} };
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const worker = new IngestionWorker({
    repository, sessionCrypto: crypto, createUpdateSource: () => source, now: () => NOW, log: (event, fields) => logs.push({ event, fields }),
    ...(feed ? { entryDecider: new LivePriceEntryDecider(feed, 'fake', () => NOW) } : {}),
  });
  await worker.reconcile();
  const post = (id: number, text: string, edit = false) => handlers.onUpdate({
    type: edit ? 'edit' : 'new', chatId: CHAT, messageId: id, date: NOW / 1000 - 5, ...(edit ? { editDate: NOW / 1000 - 1 } : {}), text, isService: false,
  } as Parameters<UpdateSourceHandlers['onUpdate']>[0]);
  const signal = async (id: number) => (await repository.listSignals(50, WS)).find((s) => s.rootTelegramMessageId === String(id));
  return { worker, post, signal, logs, repository };
}

test('worker: a price-only signal is decided on arrival; an explicit one is left alone', async () => {
  const feed = new FakeFeed(108.2, 108.21);
  const h = await listen(feed);
  h.post(1, 'SELL CADJPY @ 108.250 SL 108.600 TP 107.750');
  h.post(2, 'BUY LIMIT EURUSD @ 1.0500 SL 1.0450 TP 1.0600');
  await h.worker.drain();
  assert.equal((await h.signal(1))?.entrySpecification.decision?.orderType, 'LIMIT');
  assert.equal((await h.signal(2))?.entrySpecification.decision, undefined);
  assert.deepEqual(feed.asked, ['CADJPY']);
  const log = h.logs.find((l) => l.event === 'entry.decided');
  assert.deepEqual(log?.fields, { workspaceId: WS, outcome: 'LIMIT', saved: true });
  await h.worker.stop();
});

test('worker: a slow price does not delay the next message, and a changed entry is not given the old answer', async () => {
  const feed = new FakeFeed(108.2, 108.21);
  const quote = feed.result as PriceResult;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  feed.result = async () => { calls += 1; if (calls === 1) await gate; return quote; };
  const h = await listen(feed);
  h.post(1, 'SELL CADJPY @ 108.250 SL 108.600 TP 107.750');
  h.post(1, 'SELL CADJPY @ 108.100 SL 108.600 TP 107.750', true); // corrected while the first price is pending
  h.post(2, 'Good morning');
  for (let i = 0; i < 100 && (await h.repository.listMessages(10, WS)).length < 2; i += 1) await sleep(5);
  assert.equal((await h.repository.listMessages(10, WS)).length, 2, 'stored while the first price is still pending');
  release();
  await h.worker.drain();
  const signal = await h.signal(1);
  assert.equal(signal?.entrySpecification.price, '108.100');
  assert.equal(signal?.entrySpecification.decision?.orderType, 'MARKET', '108.100 is below the market');
  await h.worker.stop();
});

test('worker: an edit that only changes the targets keeps the decision; the channel style is used', async () => {
  const feed = new FakeFeed(108.2, 108.21);
  const h = await listen(feed, 'ALWAYS_MARKET');
  h.post(1, 'SELL CADJPY @ 108.250 SL 108.600');
  await h.worker.drain();
  h.post(1, 'SELL CADJPY @ 108.250 SL 108.600 TP 107.750', true);
  await h.worker.drain();
  const signal = await h.signal(1);
  assert.deepEqual(signal?.takeProfitLevels, ['107.750']);
  assert.equal(signal?.entrySpecification.decision?.orderType, 'MARKET');
  assert.equal(h.logs.filter((l) => l.event === 'entry.decided').length, 1);
  assert.deepEqual(feed.asked, [], 'always-market needs no price');
  await h.worker.stop();
});

test('worker: without a price feed, or when it throws, messages are still stored', async () => {
  const off = await listen(undefined);
  off.post(1, 'SELL CADJPY @ 108.250 SL 108.600');
  await off.worker.drain();
  assert.equal((await off.signal(1))?.entrySpecification.decision, undefined);
  await off.worker.stop();

  const broken = new FakeFeed(1, 1);
  broken.result = async () => { throw new Error('unexpected'); };
  const h = await listen(broken);
  h.post(1, 'SELL CADJPY @ 108.250 SL 108.600');
  await h.worker.drain();
  assert.ok(await h.signal(1));
  assert.ok(h.logs.some((l) => l.event === 'entry.decision_failed'));
  await h.worker.stop();
});
