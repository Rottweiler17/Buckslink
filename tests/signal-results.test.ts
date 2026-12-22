/** Signal results worked out from price bars. Invented signals and prices; no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { EntrySpecification, StoredSignal } from '../packages/contracts/src/signal.js';
import { arrivalOrder, evaluateSignal, priceOnlyEntry, trackFromSignal, type PriceBar, type SignalChange, type SignalTrack } from '../services/signal-engine/src/result-evaluator.js';
import { SignalContextResolver } from '../services/signal-engine/src/context-resolver.js';
import { dayRanges, MAX_HISTORY_REQUESTS_PER_HOUR, TiingoPriceHistory, type HistoryResult } from '../services/market-data/src/tiingo-price-history.js';
import { buildSignalResults } from '../services/market-data/src/signal-results.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { signToken } from '../services/api/src/auth.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';

const T0 = Date.parse('2026-12-15T10:00:00Z'); // a Tuesday
const MIN = 60_000;
const DAY = 86_400_000;
/** [open, high, low, close] per minute from T0. */
const bars = (rows: Array<[number, number, number, number]>, from = T0): PriceBar[] =>
  rows.map(([open, high, low, close], i) => ({ start: from + i * MIN, open, high, low, close }));
const track = (direction: 'BUY' | 'SELL', entry: EntrySpecification, stopLoss: string, takeProfits: string[], later: SignalChange[] = []): SignalTrack =>
  ({ postedAt: T0, instrument: 'EURUSD', instrumentChanged: false, changes: [{ at: T0, direction, entry, stopLoss, takeProfits }, ...later] });
const market: EntrySpecification = { type: 'MARKET' };
const run = (t: SignalTrack, b: PriceBar[], now = T0 + 60 * MIN) => evaluateSignal(t, b, undefined, now);
const brief = (r: ReturnType<typeof run>) => `${r.status} ${r.verdict} ${r.tpHits}/${r.tpTotal}`;

test('results: market BUY and its mirror-image SELL give the same win and loss', () => {
  const up: Array<[number, number, number, number]> = [[100, 101, 99, 100], [100, 106, 100, 105]];
  const down: Array<[number, number, number, number]> = [[100, 101, 99, 100], [100, 100, 94, 95]];
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars(up))), 'TP_HIT WIN 1/1');
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars(down))), 'SL_HIT LOSS 0/1');
  assert.equal(brief(run(track('SELL', market, '105', ['95']), bars(down))), 'TP_HIT WIN 1/1');
  assert.equal(brief(run(track('SELL', market, '105', ['95']), bars(up))), 'SL_HIT LOSS 0/1');
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars([[100, 101, 99, 100]]))), 'OPEN NONE 0/1');
});

test('results: TP1 then stop-loss is a win with one target; targets are read in price order', () => {
  const r = run(track('SELL', market, '105', ['90', '95', 'OPEN']), bars([[100, 101, 99, 100], [99, 99, 94, 96], [96, 106, 96, 105]]));
  assert.equal(brief(r), 'SL_HIT WIN 1/2');
  assert.equal(r.finishedAt, new Date(T0 + 2 * MIN).toISOString());
});

test('results: stop-loss and target in the same minute is unclear, never a guess', () => {
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars([[100, 101, 99, 100], [100, 106, 94, 100]]))), 'UNCLEAR NONE 0/1');
  // Opening beyond a level settles the order.
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars([[100, 101, 99, 100], [94, 106, 93, 100]]))), 'SL_HIT LOSS 0/1');
  assert.equal(brief(run(track('BUY', market, '95', ['105']), bars([[100, 101, 99, 100], [106, 107, 93, 100]]))), 'TP_HIT WIN 1/1');
});

test('results: limit entries wait for the price, and the entry minute is handled honestly', () => {
  const limit: EntrySpecification = { type: 'LIMIT', price: '98' };
  assert.equal(brief(run(track('BUY', limit, '95', ['105']), bars([[100, 106, 99, 100]]))), 'WAITING NONE 0/1', 'a target reached before entry is no win');
  assert.equal(brief(run(track('BUY', limit, '95', ['105']), bars([[100, 101, 97, 98], [98, 106, 98, 105]]))), 'TP_HIT WIN 1/1');
  assert.equal(brief(run(track('BUY', limit, '95', ['105']), bars([[100, 101, 94, 96]]))), 'SL_HIT LOSS 0/1', 'the stop is below the entry, so entry came first');
  const unclear = run(track('BUY', limit, '95', ['105']), bars([[100, 106, 97, 98]]));
  assert.deepEqual([unclear.status, unclear.reason], ['UNCLEAR', 'ENTRY_MINUTE']);
  assert.equal(brief(run(track('BUY', limit, '95', ['105']), bars([[100, 106, 97, 106]]))), 'TP_HIT WIN 1/1', 'closing beyond the target settles it');
  assert.equal(brief(run(track('SELL', { type: 'STOP', price: '98' }, '103', ['95']), bars([[100, 101, 99, 99], [99, 99, 94, 96]]))), 'TP_HIT WIN 1/1');
});

test('results: price-only entries use the channel style', () => {
  const at: EntrySpecification = { type: 'AT_PRICE', price: '98' };
  const rows = bars([[100, 101, 99, 100], [100, 106, 99, 105]]);
  assert.equal(run(track('BUY', at, '95', ['105']), rows).status, 'WAITING');
  assert.equal(evaluateSignal(track('BUY', at, '95', ['105']), rows, 'ALWAYS_MARKET', T0 + 60 * MIN).status, 'TP_HIT');
  // The type is fixed at the start: a limit does not become a market order after the price moves away.
  assert.equal(run(track('BUY', { type: 'RANGE', range: { min: '96', max: '98' } }, '95', ['105']), rows).status, 'WAITING');
});

test('results: nothing before the message counts, and later edits cannot rewrite history', () => {
  const before = bars([[100, 106, 94, 100]], T0 - MIN);
  assert.equal(run(track('BUY', market, '95', ['105']), [...before, ...bars([[100, 101, 99, 100]])]).status, 'OPEN');
  const rows = bars([[100, 101, 99, 100], [100, 100, 94, 95], [95, 110, 95, 110]]);
  const edited = track('BUY', market, '95', ['105'], [{ at: T0 + 90_000, entry: { type: 'LIMIT', price: '94.5' }, stopLoss: '90' }]);
  assert.equal(brief(run(edited, rows)), 'SL_HIT LOSS 0/1');
  const kept = track('BUY', market, '95', ['105'], [{ at: T0 + 30_000, stopLoss: '90' }]);
  assert.equal(brief(run(kept, rows)), 'TP_HIT WIN 1/1', 'a stop moved in time does apply');
});

test('results: breakeven, close and cancel updates', () => {
  const rows = bars([[100, 101, 99, 100], [100, 103, 100, 103], [103, 103, 99, 99]]);
  assert.equal(brief(run(track('BUY', market, '95', ['105'], [{ at: T0 + 2 * MIN, breakeven: true }]), rows)), 'SL_HIT NONE 0/1');
  assert.equal(run(track('BUY', market, '95', ['105'], [{ at: T0 + 2 * MIN, close: true }]), rows).status, 'CLOSED_BY_CHANNEL');
  assert.equal(run(track('BUY', { type: 'LIMIT', price: '96' }, '95', ['105'], [{ at: T0 + 2 * MIN, cancel: true }]), rows).status, 'CANCELLED');
  assert.equal(run(track('BUY', market, '95', ['105'], [{ at: T0 + 30 * MIN, close: true }]), rows).status, 'CLOSED_BY_CHANNEL', 'also after the last bar');
});

test('results: missing or impossible levels are not scored', () => {
  const rows = bars([[100, 101, 99, 100]]);
  assert.equal(run(track('BUY', market, '', ['105']), rows).reason, 'NO_STOP_LOSS');
  assert.equal(run(track('BUY', market, '95', ['OPEN']), rows).reason, 'NO_TAKE_PROFIT');
  assert.equal(run(track('BUY', market, '101', ['105']), rows).reason, 'LEVELS_ALREADY_PASSED');
  assert.equal(run({ ...track('BUY', market, '95', ['105']), instrumentChanged: true }, rows).reason, 'INSTRUMENT_CHANGED');
});

test('results: seven-day window, and missing prices are flagged but weekends are not', () => {
  const rows = bars([[100, 101, 99, 100]]);
  assert.equal(run(track('BUY', market, '95', ['105']), rows, T0 + 8 * DAY).status, 'EXPIRED');
  assert.equal(run(track('BUY', { type: 'LIMIT', price: '96' }, '95', ['105']), rows, T0 + 8 * DAY).status, 'NOT_FILLED');
  assert.equal(run(track('BUY', market, '95', ['105']), rows, T0 + 5 * 3_600_000).dataGap, true);
  for (const posted of ['2026-12-18T21:50:00Z', '2026-12-19T15:00:00Z', '2026-12-20T09:00:00Z']) {
    const at = Date.parse(posted);
    const t: SignalTrack = { postedAt: at, instrument: 'EURUSD', instrumentChanged: false, changes: [{ at, direction: 'BUY', entry: market, stopLoss: '95', takeProfits: ['105'] }] };
    const sunday = bars([[100, 101, 99, 100]], Date.parse('2026-12-20T22:05:00Z'));
    assert.equal(run(t, sunday, Date.parse('2026-12-20T22:30:00Z')).dataGap, undefined, posted);
  }
});

/** A stored signal built by the real parser and resolver from invented messages. */
function storedSignal(messages: Array<{ id: string; at: number; text: string; replyTo?: string }>, sourceId = 'source-1'): StoredSignal {
  const resolver = new SignalContextResolver();
  let signal: StoredSignal | undefined;
  for (const m of messages) {
    const r = resolver.resolveMessage({
      sourceId, telegramMessageId: m.id, content: m.text, messageAt: new Date(m.at).toISOString(),
      ...(m.replyTo ? { replyToTelegramMessageId: m.replyTo } : {}), ...(signal && !m.replyTo ? { editedAt: new Date(m.at).toISOString() } : {}),
    }, signal ? [signal] : []);
    assert.ok(r.signal && r.revision, `${m.text}: ${r.reason}`);
    signal = { ...r.signal, revisions: [...(signal?.revisions ?? []), r.revision] };
  }
  return signal!;
}

test('results: history is rebuilt from real revisions, with the original levels first', () => {
  const signal = storedSignal([
    { id: '1', at: T0, text: 'BUY EURUSD NOW\nSL 95\nTP 105' },
    { id: '2', at: T0 + 90_000, text: 'Move SL to 90', replyTo: '1' },
  ]);
  assert.equal(signal.stopLoss, '90');
  const t = trackFromSignal(signal);
  assert.deepEqual(t.changes.map((c) => c.stopLoss), ['95', '90']);
  assert.equal(brief(run(t, bars([[100, 101, 99, 100], [100, 100, 94, 95], [95, 110, 95, 110]]))), 'SL_HIT LOSS 0/1');
});

test('results: channel summary, one price fetch per symbol, none for unusable signals', async () => {
  const asked: string[] = [];
  const history = {
    getBars: async (symbol: string): Promise<HistoryResult> => {
      asked.push(symbol);
      return symbol === 'EURUSD' ? { ok: true, bars: bars([[100, 101, 99, 100], [100, 106, 100, 105]]) } : { ok: false, reason: 'RATE_LIMITED' };
    },
  };
  const signals = [
    storedSignal([{ id: '1', at: T0, text: 'BUY EURUSD NOW\nSL 95\nTP 105' }]),
    storedSignal([{ id: '2', at: T0, text: 'SELL EURUSD NOW\nSL 105\nTP 95' }]),
    storedSignal([{ id: '3', at: T0, text: 'BUY GBPUSD NOW\nSL 95\nTP 105' }]),
    storedSignal([{ id: '4', at: T0, text: 'BUY AUDUSD NOW\nTP 105' }]),
    storedSignal([{ id: '5', at: T0 - 20 * DAY, text: 'BUY EURUSD NOW\nSL 95\nTP 105' }]),
  ];
  const out = await buildSignalResults({ signals, sources: [{ id: 'source-1', displayTitle: 'Invented' }], history, days: 7, now: T0 + 60 * MIN });
  assert.deepEqual(asked.sort(), ['EURUSD', 'GBPUSD']);
  assert.deepEqual(out.channels, [{ sourceId: 'source-1', title: 'Invented', signals: 4, wins: 1, losses: 1, running: 0, other: 2, countedR: 2, netR: 0, winRatePercent: 50 }]);
  assert.deepEqual(out.results.map((r) => r.reason).filter(Boolean).sort(), ['NO_STOP_LOSS', 'RATE_LIMITED']);
  assert.doesNotMatch(JSON.stringify(out), /"(open|high|low|close|bars)"/, 'no prices in the answer');
});

test('results in R: stop, targets in equal parts, breakeven, gaps, closes and expiry', () => {
  const r = (t: SignalTrack, rows: Array<[number, number, number, number]>, now?: number) => run(t, bars(rows), now).resultR;
  const start: [number, number, number, number] = [100, 101, 99, 100];
  assert.equal(r(track('BUY', market, '95', ['110']), [start, [100, 111, 100, 110]]), 2);
  assert.equal(r(track('SELL', market, '105', ['90']), [start, [100, 106, 100, 105]]), -1);
  assert.equal(r(track('BUY', market, '95', ['105', '115']), [start, [100, 106, 100, 105], [105, 105, 94, 95]]), 0, 'half +1, half -1');
  assert.equal(r(track('BUY', market, '95', ['110'], [{ at: T0 + MIN, breakeven: true }]), [start, [100, 103, 99, 99]]), 0);
  assert.equal(r(track('BUY', market, '95', ['110']), [start, [90, 91, 89, 90]]), -2, 'opened beyond the stop');
  assert.equal(r(track('BUY', market, '95', ['110'], [{ at: T0 + MIN, close: true }]), [start, [103, 104, 103, 104]]), 0.6);
  assert.equal(r(track('SELL', market, '105', ['80']), [[100, 101, 98, 99]], T0 + 8 * DAY), 0.2);
  // The risk is what was risked at entry, even if the stop is widened later.
  assert.equal(r(track('BUY', market, '95', ['110'], [{ at: T0 + MIN, stopLoss: '90' }]), [start, [100, 100, 89, 90]]), -2);
  assert.equal(r(track('BUY', market, '95', ['110']), [start]), undefined, 'still open');
  assert.equal(r(track('BUY', market, '95', ['105']), [start, [100, 106, 94, 100]]), undefined, 'unclear');
});

test('limit or market: from the price just after posting, for every direction and style', () => {
  const rows = bars([[100, 101, 99, 100]], T0 + 20_000);
  const order = (direction: 'BUY' | 'SELL', price: string, style: 'PRICE_RELATIVE' | 'ALWAYS_MARKET' = 'PRICE_RELATIVE', b = rows) =>
    arrivalOrder(priceOnlyEntry(track(direction, { type: 'AT_PRICE', price }, '95', ['105']))!, b, style);
  assert.deepEqual([order('SELL', '101'), order('SELL', '99'), order('BUY', '99'), order('BUY', '101'), order('BUY', '100')], ['LIMIT', 'MARKET', 'LIMIT', 'MARKET', 'MARKET']);
  assert.equal(order('SELL', '101', 'ALWAYS_MARKET'), 'MARKET');
  assert.equal(order('SELL', '101', 'PRICE_RELATIVE', bars([[100, 101, 99, 100]], T0 + 10 * MIN)), undefined, 'closed market: no answer');
  assert.equal(priceOnlyEntry(track('BUY', { type: 'LIMIT', price: '99' }, '95', ['105'])), undefined, 'the wording already says it');
  // A new TP keeps the original moment; a new entry price is judged from when it was posted.
  const at: EntrySpecification = { type: 'AT_PRICE', price: '99' };
  assert.equal(priceOnlyEntry(track('BUY', at, '95', ['105'], [{ at: T0 + MIN, direction: 'BUY', entry: { ...at }, takeProfits: ['106'] }]))?.at, T0);
  assert.equal(priceOnlyEntry(track('BUY', at, '95', ['105'], [{ at: T0 + MIN, direction: 'BUY', entry: { ...at, price: '98' } }]))?.at, T0 + MIN);
});

test('limit or market: answered even without a stop-loss, and nothing is written back', async () => {
  const signal = storedSignal([{ id: '1', at: T0, text: 'SELL EURUSD @ 101\nTP 95' }]);
  const before = JSON.stringify(signal);
  const history = { getBars: async (): Promise<HistoryResult> => ({ ok: true, bars: bars([[100, 100.5, 99, 100]]) }) };
  const out = await buildSignalResults({ signals: [signal], sources: [], history, days: 7, now: T0 + 60 * MIN });
  assert.deepEqual([out.results[0].entryOrder, out.results[0].reason, out.results[0].version], ['LIMIT', 'NO_STOP_LOSS', 1]);
  assert.equal(JSON.stringify(signal), before);
});

test('price history: request shape, failures and the hourly cap', async () => {
  assert.deepEqual(dayRanges(['2026-12-05', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-09']),
    [['2026-12-01', '2026-12-04'], ['2026-12-05', '2026-12-05'], ['2026-12-09', '2026-12-09']]);
  const urls: string[] = [];
  let reply = (): Response => Response.json([{ date: '2026-12-15T10:00:00.000Z', open: 1, high: 2, low: 1, close: 2 }]);
  const make = () => new TiingoPriceHistory({ apiKey: 'synthetic-key', fetch: (async (url: string) => { urls.push(String(url)); return reply(); }) as typeof fetch });
  assert.deepEqual(await make().getBars('EURUSD', ['2026-12-15']), { ok: true, bars: [{ start: T0, open: 1, high: 2, low: 1, close: 2 }] });
  assert.match(urls[0], /\/fx\/eurusd\/prices\?startDate=2026-12-15&endDate=2026-12-15&resampleFreq=1min$/);
  assert.ok(!urls[0].includes('synthetic-key'));
  for (const [status, reason] of [[401, 'UNAUTHORIZED'], [404, 'UNSUPPORTED_SYMBOL'], [429, 'RATE_LIMITED'], [500, 'UNAVAILABLE']] as const) {
    reply = () => new Response('{}', { status });
    assert.deepEqual(await make().getBars('EURUSD', ['2026-12-15']), { ok: false, reason });
  }
  reply = () => Response.json([{ date: '2026-12-15T10:00:00.000Z', open: 1, high: 0.5, low: 1, close: 2 }]);
  assert.deepEqual(await make().getBars('EURUSD', ['2026-12-15']), { ok: false, reason: 'INVALID_RESPONSE' });
  assert.deepEqual(await make().getBars('US30', ['2026-12-15']), { ok: false, reason: 'UNSUPPORTED_SYMBOL' });

  reply = () => Response.json([]);
  const capped = make();
  urls.length = 0;
  for (let i = 0; i < MAX_HISTORY_REQUESTS_PER_HOUR; i += 1) assert.ok((await capped.getBars('EURUSD', ['2026-12-15'])).ok);
  assert.deepEqual(await capped.getBars('EURUSD', ['2026-12-15']), { ok: false, reason: 'RATE_LIMITED' });
  assert.equal(urls.length, MAX_HISTORY_REQUESTS_PER_HOUR);
});

test('results API: needs sign-in, stays inside the workspace, and says when the feed is off', async () => {
  const secret = 'buckslink-test-secret-at-least-32-characters-long';
  const WS = '00000000-0000-0000-0000-000000000001';
  const OTHER = '00000000-0000-0000-0000-000000000077';
  const repository = new FixtureObservatoryRepository();
  await repository.upsertSource({ telegramChatId: '-1001', displayTitle: 'Invented', enabled: true }, WS);
  await repository.ingest({
    kind: 'new', sourceTelegramChatId: '-1001', telegramMessageId: '1', text: 'BUY EURUSD NOW\nSL 95\nTP 105',
    messageAt: new Date(Date.now() - 5 * MIN).toISOString(), metadata: {},
  }, WS);
  const token = async (workspaceId: string): Promise<string> => {
    const now = Date.now();
    const sessionId = `s-${workspaceId}`;
    await repository.addWorkspaceMember(workspaceId, 'synthetic-viewer', 'VIEWER');
    await repository.createSession({ id: sessionId, userId: 'synthetic-viewer', workspaceId, role: 'VIEWER', expiresAt: new Date(now + DAY).toISOString(), createdAt: new Date(now).toISOString() });
    return signToken({ sessionId, userId: 'synthetic-viewer', workspaceId, role: 'VIEWER', issuedAt: now, expiresAt: now + DAY }, secret);
  };
  const get = async (history: Parameters<typeof createObservatoryApi>[5], query: string, bearer?: string) => {
    const server = createObservatoryApi({ NODE_ENV: 'test', AUTH_SECRET: secret, AUTH_ENFORCED: true }, repository, undefined, undefined, undefined, history);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/signals/results${query}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
      return { status: res.status, body: await res.json() as { code?: string; results?: unknown[] } };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  const history = { getBars: async (): Promise<HistoryResult> => ({ ok: true, bars: [] }) };
  assert.equal((await get(history, '')).status, 401);
  assert.deepEqual([(await get(undefined, '', await token(WS))).status, (await get(undefined, '', await token(WS))).body.code], [409, 'PRICE_FEED_DISABLED']);
  assert.equal((await get(history, '?days=400', await token(WS))).status, 400);
  assert.equal((await get(history, '?days=7', await token(WS))).body.results?.length, 1);
  assert.equal((await get(history, '', await token(OTHER))).body.results?.length, 0);
});
