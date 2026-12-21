/** Per-channel entry resolution (owner decision 2026-12-21). Synthetic values only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEntryOrder } from '../services/signal-engine/src/entry-resolver.js';
import { parseSignal } from '../services/signal-engine/src/parser.js';

const atPrice = (price: string) => ({ type: 'AT_PRICE' as const, price });

test('PRICE_RELATIVE, SELL: entry above the current price is a SELL LIMIT at the entry', () => {
  const r = resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440'), currentPrice: 104.4 });
  assert.equal(r.style, 'PRICE_RELATIVE', 'default style');
  assert.equal(r.orderType, 'LIMIT');
  assert.equal(r.price, '104.440');
  assert.equal(r.explicit, false);
  assert.match(r.rule, /SELL LIMIT at 104\.440/);
});

test('PRICE_RELATIVE, SELL: entry at or below the current price is MARKET', () => {
  const below = resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440'), currentPrice: 104.5 });
  assert.equal(below.orderType, 'MARKET');
  assert.equal(below.price, '104.5');
  const equal = resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440'), currentPrice: 104.44 });
  assert.equal(equal.orderType, 'MARKET', 'equal price: market');
  assert.match(equal.rule, /is at the current price/);
});

test('PRICE_RELATIVE, BUY: entry below the current price is a BUY LIMIT; at or above is MARKET', () => {
  assert.equal(resolveEntryOrder({ direction: 'BUY', entry: atPrice('2340.5'), currentPrice: 2342 }).orderType, 'LIMIT');
  assert.equal(resolveEntryOrder({ direction: 'BUY', entry: atPrice('2340.5'), currentPrice: 2338 }).orderType, 'MARKET');
  assert.equal(resolveEntryOrder({ direction: 'BUY', entry: atPrice('2340.5'), currentPrice: 2340.5 }).orderType, 'MARKET');
});

test('PRICE_RELATIVE without a current price: unresolved, with the rule in words', () => {
  const r = resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440') });
  assert.equal(r.orderType, 'UNRESOLVED');
  assert.equal(r.rule, 'Needs the current price: SELL LIMIT at 104.440 if the current price is below it; otherwise SELL at market.');
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440'), currentPrice: bad }).orderType, 'UNRESOLVED', `invalid price ${bad}`);
  }
});

test('ALWAYS_MARKET: every AT_PRICE entry is MARKET, whatever the current price', () => {
  for (const currentPrice of [100, 110, undefined]) {
    const r = resolveEntryOrder({ direction: 'SELL', entry: atPrice('104.440'), style: 'ALWAYS_MARKET', currentPrice });
    assert.equal(r.orderType, 'MARKET');
    assert.equal(r.style, 'ALWAYS_MARKET');
    assert.match(r.rule, /always market/);
  }
});

test('explicit wording in the message always wins over the channel style', () => {
  const limit = resolveEntryOrder({ direction: 'BUY', entry: { type: 'LIMIT', price: '1.0500' }, style: 'ALWAYS_MARKET', currentPrice: 1.04 });
  assert.deepEqual([limit.orderType, limit.price, limit.explicit], ['LIMIT', '1.0500', true]);
  const stop = resolveEntryOrder({ direction: 'SELL', entry: { type: 'STOP', price: '1.2000' }, currentPrice: 1.25 });
  assert.deepEqual([stop.orderType, stop.explicit], ['STOP', true]);
  const market = resolveEntryOrder({ direction: 'BUY', entry: { type: 'MARKET' }, currentPrice: 1.1 });
  assert.deepEqual([market.orderType, market.price, market.explicit], ['MARKET', '1.1', true]);
  assert.equal(resolveEntryOrder({ direction: 'BUY', entry: { type: 'RANGE', range: { min: '1', max: '2' } } }).orderType, 'RANGE');
  assert.equal(resolveEntryOrder({ direction: 'BUY', entry: { type: 'UNKNOWN' } }).orderType, 'UNRESOLVED');
});

test('end to end: a synthetic message in the common channel format parses and resolves', () => {
  const parsed = parseSignal('🔻 SELL AUDJPY @ 104.440\n\n🔸 SL : 104.790 (-35)\n🔹 TP : 103.940 (+50)\n\nSynthetic footer line', '1');
  assert.equal(parsed.classification, 'OBSERVED');
  assert.deepEqual([parsed.instrument, parsed.direction, parsed.entry.type, parsed.entry.price], ['AUDJPY', 'SELL', 'AT_PRICE', '104.440']);
  assert.equal(parsed.stopLoss, '104.790');
  assert.deepEqual(parsed.takeProfits, ['103.940']);
  assert.deepEqual(parsed.warnings, []);
  const r = resolveEntryOrder({ direction: parsed.direction, entry: parsed.entry, currentPrice: 104.4 });
  assert.deepEqual([r.orderType, r.price], ['LIMIT', '104.440']);
});

test('legacy signals stored as UNKNOWN with a price are treated as AT_PRICE', () => {
  const r = resolveEntryOrder({ direction: 'SELL', entry: { type: 'UNKNOWN', price: '104.440' }, currentPrice: 104.4 });
  assert.deepEqual([r.orderType, r.price, r.explicit], ['LIMIT', '104.440', false]);
  assert.equal(resolveEntryOrder({ direction: 'SELL', entry: { type: 'UNKNOWN' }, currentPrice: 104.4 }).orderType, 'UNRESOLVED', 'no price: still unresolved');
});

