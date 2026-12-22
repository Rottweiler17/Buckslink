/** Follow-up messages: what counts as an update, what does not, and what it changes. Invented messages only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { StoredSignal } from '../packages/contracts/src/signal.js';
import { parseSignal } from '../services/signal-engine/src/parser.js';
import { SignalContextResolver } from '../services/signal-engine/src/context-resolver.js';
import { applyTargetChanges } from '../services/signal-engine/src/update-parser.js';
import { evaluateSignal, trackFromSignal, type PriceBar } from '../services/signal-engine/src/result-evaluator.js';
import { createObservatoryApi } from '../services/api/src/server.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';

const T0 = Date.parse('2026-12-15T10:00:00Z');
const MIN = 60_000;
const actionOf = (text: string) => parseSignal(text, '1').action;

test('updates: common wordings are understood', () => {
  const expected: Record<string, string[]> = {
    MODIFY_TP: ['New TP 2660', 'Move TP to 2660', 'TP moved to 2660', 'TP now 2660', 'Change TP2 to 2670', 'XAUUSD new TP 2660', 'New TP 1.0900'],
    MODIFY_SL: ['Move SL to 2640', 'SL moved to 2640', 'Change SL to 2640', 'Move stop loss to 2640', 'Trail stop to 2655', 'move gold SL to 2645', 'New SL: 2640 New TP: 2670'],
    BREAKEVEN: ['Move SL to entry', 'Set breakeven', 'Move stop to break even', 'TP1 hit, move SL to entry', 'SL to BE'],
    CLOSE: ['Close now', 'Close gold now', 'Close XAUUSD', 'Close the trade', 'Close all trades', 'Please close this', 'Closed at 2655', 'Closed at breakeven', 'Close trade if you are in profit'],
    PARTIAL_CLOSE: ['Close half', 'Close 30%', 'Take partials', 'Close partial'],
    CANCEL: ['Cancel', 'Cancel this', 'Delete the order', 'Remove the buy limit', 'Cancel pending order'],
    STATUS_UPDATE: ['TP1 hit', 'TP1 done', 'TP 1 ✅', 'All TP hit', 'SL hit', 'Hit SL', 'Target reached'],
  };
  for (const [type, texts] of Object.entries(expected)) {
    for (const text of texts) assert.equal(actionOf(text)?.type, type, text);
  }
  assert.equal(actionOf('All TP hit')?.parameters?.explanation, 'All take-profits hit');
  assert.equal(actionOf('Close 30%')?.parameters?.percentage, 30);
});

test('updates: negations, plans, conditions and market talk are not instructions', () => {
  for (const text of [
    'Do not close now', "Don't close yet", 'Do not move SL to entry', 'We may move TP to 2660 later', 'We will close soon',
    'Move SL to BE after TP1', 'If TP1 hits, move SL to entry', 'Close half at TP1', 'Daily close above 2650', 'Gold close above 2650 is bullish',
    'Market closed now', 'Close to TP1 now', 'Stopped at breakeven', 'cancel our meeting', 'Good morning, new TP tomorrow', 'Move TP to 40 pips', 'Update TP1',
  ]) assert.equal(actionOf(text), undefined, text);
});

test('updates: a complete signal that ends with advice is still a new signal', () => {
  for (const advice of ['Move SL to entry after TP1', 'Move SL to entry at first target', 'Close half at TP1', 'Take partials', 'Set breakeven']) {
    const text = `BUY XAUUSD 2650\nSL 2640\nTP1 2660\nTP2 2670\n${advice}`;
    const result = new SignalContextResolver().resolveMessage({ sourceId: 's', telegramMessageId: '1', content: text, messageAt: new Date(T0).toISOString() }, []);
    assert.equal(result.action, 'created', advice);
    assert.deepEqual([result.signal?.stopLoss, result.signal?.takeProfitLevels], ['2640', ['2660', '2670']]);
  }
});

test('a bare "TP1" is never read as a take-profit at price 1', () => {
  assert.deepEqual(parseSignal('SELL EURUSD 1.0850\nSL 1.0900\nTP1 1.0800\nTP2: OPEN\nBE after TP1', '1').takeProfits, ['1.0800', 'OPEN']);
  assert.deepEqual(parseSignal('SELL EURUSD 1.0850\nSL 1.0900\nTP 1.0800', '1').takeProfits, ['1.0800']);
  assert.deepEqual(parseSignal('SELL EURUSD 1.0850\nSL 1.0900\nTP1 HIT', '1').takeProfits, []);
});

test('updates: numbered targets replace one level, an unnumbered one replaces the list', () => {
  assert.deepEqual(applyTargetChanges(['10', '20', '30'], [{ index: 2, price: '25' }]), ['10', '25', '30']);
  assert.deepEqual(applyTargetChanges(['10'], [{ index: 2, price: '20' }]), ['10', '20']);
  assert.deepEqual(applyTargetChanges(['10'], [{ index: 5, price: '20' }]), ['10', '20'], 'no holes');
  assert.deepEqual(applyTargetChanges(['10', '20'], [{ price: '15' }]), ['15']);
});

function thread(messages: string[]): { signal: StoredSignal; last: ReturnType<SignalContextResolver['resolveMessage']> } {
  const resolver = new SignalContextResolver();
  let signal: StoredSignal | undefined;
  let last!: ReturnType<SignalContextResolver['resolveMessage']>;
  messages.forEach((content, i) => {
    last = resolver.resolveMessage({ sourceId: 's', telegramMessageId: String(i + 1), content, messageAt: new Date(T0 + i * MIN).toISOString(), ...(i ? { replyToTelegramMessageId: '1' } : {}) }, signal ? [signal] : []);
    if (last.action !== 'ambiguous') signal = { ...last.signal!, revisions: [...(signal?.revisions ?? []), last.revision!] };
  });
  return { signal: signal!, last };
}

test('updates: the stored signal gets the new take-profit, with the stop-loss if both move', () => {
  const tp = thread(['BUY EURUSD NOW\nSL 95\nTP1 105\nTP2 110', 'Change TP2 to 112']).signal;
  assert.deepEqual([tp.takeProfitLevels, tp.stopLoss, tp.lastActionType, tp.lifecycleStatus], [['105', '112'], '95', 'MODIFY_TP', 'MODIFIED']);
  assert.match(tp.revisions![1].explanation, /Take-profit now 105, 112/);
  const both = thread(['BUY EURUSD NOW\nSL 95\nTP 105', 'Move SL to 97 and TP to 120']).signal;
  assert.deepEqual([both.stopLoss, both.takeProfitLevels], ['97', ['120']]);
});

test('updates: a take-profit on the wrong side of the stop-loss is refused', () => {
  const { signal, last } = thread(['SELL EURUSD NOW\nSL 105\nTP 95', 'New TP 106']);
  assert.equal(last.action, 'ambiguous');
  assert.match(last.reason ?? '', /wrong side/);
  assert.deepEqual(signal.takeProfitLevels, ['95']);
});

test('updates: results use a changed take-profit from when it was posted, and keep targets already reached', () => {
  const bars = (rows: number[][]): PriceBar[] => rows.map(([open, high, low, close], i) => ({ start: T0 + i * MIN, open, high, low, close }));
  const result = (messages: string[], rows: number[][]) => {
    const r = evaluateSignal(trackFromSignal(thread(messages).signal), bars(rows), undefined, T0 + 60 * MIN);
    return `${r.status} ${r.verdict} ${r.tpHits}/${r.tpTotal}`;
  };
  const start = 'BUY EURUSD NOW\nSL 95\nTP 110';
  assert.equal(result([start, 'New TP 103'], [[100, 101, 99, 100], [100, 104, 100, 103]]), 'TP_HIT WIN 1/1');
  assert.equal(result([start, 'New TP 103'], [[100, 104, 99, 100], [100, 101, 100, 100]]), 'OPEN NONE 0/1', 'the earlier touch does not count');
  assert.equal(result(['BUY EURUSD NOW\nSL 95\nTP1 103\nTP2 110', 'New TP 106'], [[100, 104, 99, 104], [104, 105, 103, 104]]), 'OPEN WIN 1/2');
  assert.equal(result(['BUY EURUSD NOW\nSL 95\nTP1 103\nTP2 110', 'Change TP1 to 120'], [[100, 104, 99, 104], [104, 105, 103, 104]]), 'OPEN WIN 1/2', 'a reached target cannot be moved');
});

test('identity route answers when sign-in is switched off (fixture mode) instead of hanging', async () => {
  const server = createObservatoryApi({ AUTH_ENFORCED: false }, new FixtureObservatoryRepository());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/me`, { signal: AbortSignal.timeout(3_000) });
    assert.deepEqual([res.status, (await res.json() as { code: string }).code], [404, 'AUTH_NOT_ENFORCED']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
