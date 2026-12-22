import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RATE_LIMIT_PAUSE_MS, TiingoPriceFeed } from '../services/market-data/src/tiingo-price-feed.js';

// Synthetic responses only: no request leaves this machine.
const T0 = Date.parse('2026-12-22T08:00:00Z');
const row = (ticker: string, over: object = {}) => ({ ticker, quoteTimestamp: '2026-12-22T07:59:58.123456+00:00', bidPrice: 1.05, askPrice: 1.0502, midPrice: 1.0501, ...over });

function setup(reply: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const clock = { now: T0 };
  const feed = new TiingoPriceFeed({
    apiKey: 'synthetic-key', now: () => clock.now,
    fetch: (async (url: unknown, init: RequestInit) => { calls.push({ url: String(url), init }); return reply(); }) as typeof fetch,
  });
  const one = async (symbol = 'EURUSD') => (await feed.getQuotes([symbol])).get(symbol)!;
  return { feed, calls, clock, one };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test('price feed: one request for several symbols, key only in the header, redirects refused', async () => {
  const h = setup(() => json([row('eurusd'), row('xauusd', { bidPrice: 2650, askPrice: 2650.4 })]));
  const result = await h.feed.getQuotes(['EURUSD', 'xauusd', 'EURUSD']);
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].url.endsWith('/tiingo/fx/top?tickers=eurusd,xauusd'));
  assert.ok(!h.calls[0].url.includes('synthetic-key'));
  assert.equal((h.calls[0].init.headers as Record<string, string>).Authorization, 'Token synthetic-key');
  assert.equal(h.calls[0].init.redirect, 'error');
  const gold = result.get('XAUUSD')!;
  assert.ok(gold.ok);
  assert.equal(gold.quote.mid, 2650.2);
  assert.equal(gold.quote.ageMs, 1_877);
});

test('price feed: a price is reused briefly, then asked for again, and its age keeps counting', async () => {
  const h = setup(() => json([row('eurusd')]));
  await h.one();
  h.clock.now += 2_000;
  const again = await h.one();
  assert.equal(h.calls.length, 1);
  assert.ok(again.ok && again.quote.ageMs === 3_877);
  h.clock.now += 2_000;
  await h.one();
  assert.equal(h.calls.length, 2);
});

test('price feed: stale, missing and malformed prices are reported, never guessed', async () => {
  const reason = async (body: unknown, symbol?: string) => { const r = await setup(() => json(body)).one(symbol); return r.ok ? 'ok' : r.reason; };
  assert.equal(await reason([row('eurusd', { quoteTimestamp: '2026-12-22T07:45:00Z' })]), 'STALE');
  assert.equal(await reason([]), 'UNSUPPORTED_SYMBOL');
  assert.equal(await reason([row('gbpusd')]), 'UNSUPPORTED_SYMBOL');
  assert.equal(await reason([row('eurusd', { bidPrice: null })]), 'INVALID_RESPONSE');
  assert.equal(await reason([row('eurusd', { bidPrice: 1.06 })]), 'INVALID_RESPONSE');
  assert.equal(await reason([row('eurusd', { quoteTimestamp: 'yesterday' })]), 'INVALID_RESPONSE');
  assert.equal(await reason([row('eurusd', { quoteTimestamp: '2026-12-22T09:00:00Z' })]), 'INVALID_RESPONSE');
  assert.equal(await reason({ detail: 'x' }), 'INVALID_RESPONSE');
});

test('price feed: an unsupported symbol format is never sent', async () => {
  const h = setup(() => json([]));
  assert.deepEqual(await h.one('US30'), { ok: false, reason: 'UNSUPPORTED_SYMBOL' });
  assert.equal(h.calls.length, 0);
});

test('price feed: provider failures become reasons, and a rate limit pauses requests', async () => {
  assert.deepEqual(await setup(() => json({}, 401)).one(), { ok: false, reason: 'UNAUTHORIZED' });
  assert.deepEqual(await setup(() => json({}, 500)).one(), { ok: false, reason: 'UNAVAILABLE' });
  assert.deepEqual(await setup(() => { throw new Error('network down'); }).one(), { ok: false, reason: 'UNAVAILABLE' });

  const h = setup(() => json({}, 429));
  assert.deepEqual(await h.one(), { ok: false, reason: 'RATE_LIMITED' });
  await h.one();
  assert.equal(h.calls.length, 1);
  h.clock.now += RATE_LIMIT_PAUSE_MS;
  await h.one();
  assert.equal(h.calls.length, 2);
});
