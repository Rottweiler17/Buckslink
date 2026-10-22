import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSignal } from '../services/signal-engine/src/parser.js';

test('parses a supported signal without inventing entry type', () => {
  const result = parseSignal('SELL XAUUSD @ 4185\nSL 4193\nTP1 4178\nTP2 4170', '1');
  assert.equal(result.classification, 'OBSERVED');
  assert.equal(result.instrument, 'XAUUSD');
  assert.equal(result.entry.type, 'UNKNOWN');
  assert.deepEqual(result.takeProfits, ['4178', '4170']);
});
test('parses explicitly declared pending type', () => {
  const result = parseSignal('BUY LIMIT EURUSD @ 1.0500 SL@1.0450 TP@1.0600', '2');
  assert.equal(result.entry.type, 'LIMIT');
  assert.equal(result.stopLoss, '1.0450');
});
test('leaves unsupported commands unclassified', () => {
  const result = parseSignal('CLOSE NOW', '3');
  assert.equal(result.classification, 'UNCLASSIFIED');
});
