import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SignalObservation } from '../packages/contracts/src/signal.js';
import { parseSignal } from '../services/signal-engine/src/parser.js';
import { EVALUATION_SET, type EvaluationCase } from './fixtures/signal-evaluation.js';

/** The parts of a reading that would change a trade. Warnings and wording are not compared. */
function reading(result: SignalObservation): EvaluationCase['expected'] {
  if (result.classification === 'UNCLASSIFIED') return null;
  if (!result.direction) return { ...(result.instrument ? { instrument: result.instrument } : {}), action: result.action?.type };
  const { type, price, range } = result.entry;
  const value = type === 'MARKET' ? '' : range ? ` ${range.min}-${range.max}` : price ? ` ${price}` : '';
  return {
    direction: result.direction, instrument: result.instrument, entry: `${type}${value}`,
    ...(result.stopLoss ? { sl: result.stopLoss } : {}), tps: result.takeProfits,
    ...(result.action ? { action: result.action.type } : {}),
  };
}

for (const style of new Set(EVALUATION_SET.map((c) => c.style))) {
  test(`evaluation set: ${style}`, async (t) => {
    for (const item of EVALUATION_SET.filter((c) => c.style === style)) {
      await t.test(JSON.stringify(item.text), () => assert.deepEqual(reading(parseSignal(item.text, '1')), item.expected));
    }
  });
}
