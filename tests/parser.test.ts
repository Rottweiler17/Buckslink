import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSignal } from '../services/signal-engine/src/parser.js';

test('a price without order-type wording is AT_PRICE (decided by the channel entry style), not a warning', () => {
  const result = parseSignal('SELL XAUUSD @ 4185\nSL 4193\nTP1 4178\nTP2 4170', '1');
  assert.equal(result.classification, 'OBSERVED');
  assert.equal(result.instrument, 'XAUUSD');
  assert.equal(result.direction, 'SELL');
  assert.equal(result.entry.type, 'AT_PRICE');
  assert.equal(result.entry.price, '4185');
  assert.deepEqual(result.takeProfits, ['4178', '4170']);
  assert.deepEqual(result.warnings, []);
});

test('parses explicitly declared pending type', () => {
  const result = parseSignal('BUY LIMIT EURUSD @ 1.0500 SL@1.0450 TP@1.0600', '2');
  assert.equal(result.classification, 'OBSERVED');
  assert.equal(result.instrument, 'EURUSD');
  assert.equal(result.entry.type, 'LIMIT');
  assert.equal(result.entry.price, '1.0500');
  assert.equal(result.stopLoss, '1.0450');
  assert.deepEqual(result.takeProfits, ['1.0600']);
});

test('parses market entry and normalizes GOLD to XAUUSD', () => {
  const result = parseSignal('BUY NOW GOLD SL 2330 TP 2360', '3');
  assert.equal(result.classification, 'OBSERVED');
  assert.equal(result.instrument, 'XAUUSD');
  assert.equal(result.direction, 'BUY');
  assert.equal(result.entry.type, 'MARKET');
  assert.equal(result.stopLoss, '2330');
  assert.deepEqual(result.takeProfits, ['2360']);
});

test('parses entry price ranges and multiple TP levels including OPEN', () => {
  const result = parseSignal('BUY XAUUSD 2340-2342 SL 2330 TP1 2350 TP2 2360 TP3 OPEN', '4');
  assert.equal(result.classification, 'OBSERVED');
  assert.equal(result.entry.type, 'RANGE');
  assert.deepEqual(result.entry.range, { min: '2340', max: '2342' });
  assert.equal(result.stopLoss, '2330');
  assert.deepEqual(result.takeProfits, ['2350', '2360', 'OPEN']);
});

test('parses lifecycle actions: CLOSE NOW, BREAKEVEN, PARTIAL CLOSE, CANCEL', () => {
  const closeRes = parseSignal('CLOSE NOW', '5');
  assert.equal(closeRes.classification, 'OBSERVED');
  assert.equal(closeRes.action?.type, 'CLOSE');

  const beRes = parseSignal('MOVE SL TO BREAKEVEN', '6');
  assert.equal(beRes.classification, 'OBSERVED');
  assert.equal(beRes.action?.type, 'BREAKEVEN');

  const partialRes = parseSignal('CLOSE 50%', '7');
  assert.equal(partialRes.classification, 'OBSERVED');
  assert.equal(partialRes.action?.type, 'PARTIAL_CLOSE');
  assert.equal(partialRes.action?.parameters?.percentage, 50);

  const cancelRes = parseSignal('CANCEL PENDING ORDER', '8');
  assert.equal(cancelRes.classification, 'OBSERVED');
  assert.equal(cancelRes.action?.type, 'CANCEL');
});

test('detects contradictory directions and marks signal AMBIGUOUS', () => {
  const result = parseSignal('BUY OR SELL XAUUSD @ 2350 SL 2340 TP 2370', '9');
  assert.equal(result.classification, 'AMBIGUOUS');
  assert.ok(result.ambiguityReasons?.length);
});

test('detects conflicting SL and TP and marks signal AMBIGUOUS', () => {
  // BUY with SL 2370 and TP 2350 (SL higher than TP!)
  const buyConflict = parseSignal('BUY XAUUSD 2340 SL 2370 TP 2350', '11');
  assert.equal(buyConflict.classification, 'AMBIGUOUS');
  assert.ok(buyConflict.ambiguityReasons?.some((r) => r.includes('Stop-loss') && r.includes('higher than or equal to take-profit')));

  // SELL with SL 2320 and TP 2350 (SL lower than TP!)
  const sellConflict = parseSignal('SELL XAUUSD 2340 SL 2320 TP 2350', '12');
  assert.equal(sellConflict.classification, 'AMBIGUOUS');
  assert.ok(sellConflict.ambiguityReasons?.some((r) => r.includes('Stop-loss') && r.includes('lower than or equal to take-profit')));
});

test('leaves unclassified conversational chat unclassified', () => {
  const result = parseSignal('Good morning everyone, watch the NFP release today at 14:30', '10');
  assert.equal(result.classification, 'UNCLASSIFIED');
  assert.equal(result.action, undefined);
});


