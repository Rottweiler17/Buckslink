import test from 'node:test';
import assert from 'node:assert/strict';
import { SignalContextResolver } from '../services/signal-engine/src/context-resolver.js';
import type { StoredSignal } from '../packages/contracts/src/signal.js';

test('ContextResolver creates new signal from entry message', () => {
  const resolver = new SignalContextResolver();
  const result = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '100',
      content: 'BUY XAUUSD 2340-2342 SL 2330 TP 2360',
      messageAt: '2026-10-22T10:00:00.000Z',
    },
    [],
  );

  assert.equal(result.action, 'created');
  assert.ok(result.signal);
  assert.equal(result.signal.instrument, 'XAUUSD');
  assert.equal(result.signal.direction, 'BUY');
  assert.equal(result.signal.version, 1);
  assert.equal(result.signal.lifecycleStatus, 'ACTIVE');
  assert.equal(result.revision?.revisionNumber, 1);
  assert.equal(result.revision?.actionType, 'ENTRY');
});

test('ContextResolver handles root message edits with version increment', () => {
  const resolver = new SignalContextResolver();
  const initial = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '100',
      content: 'SELL XAUUSD @ 4185 SL 4193 TP 4178',
      messageAt: '2026-10-22T10:00:00.000Z',
    },
    [],
  );

  assert.equal(initial.action, 'created');
  const signal = initial.signal!;

  const edited = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '100',
      content: 'SELL XAUUSD @ 4185 SL 4190 TP 4170',
      messageAt: '2026-10-22T10:00:00.000Z',
      editedAt: '2026-10-22T10:05:00.000Z',
    },
    [signal],
  );

  assert.equal(edited.action, 'updated');
  assert.equal(edited.signal?.version, 2);
  assert.equal(edited.signal?.stopLoss, '4190');
  assert.deepEqual(edited.signal?.takeProfitLevels, ['4170']);
  assert.equal(edited.revision?.revisionNumber, 2);
});

test('ContextResolver applies reply-linked actions (BREAKEVEN, PARTIAL_CLOSE, CLOSE)', () => {
  const resolver = new SignalContextResolver();
  const initial = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '100',
      content: 'BUY NOW GOLD SL 2330 TP 2360',
      messageAt: '2026-10-22T10:00:00.000Z',
    },
    [],
  );
  let signal = initial.signal!;

  // 1. Move SL to Breakeven via reply
  const beRes = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '101',
      replyToTelegramMessageId: '100',
      content: 'MOVE SL TO BREAKEVEN',
      messageAt: '2026-10-22T10:15:00.000Z',
    },
    [signal],
  );
  assert.equal(beRes.action, 'updated');
  assert.equal(beRes.signal?.lifecycleStatus, 'MODIFIED');
  assert.equal(beRes.signal?.version, 2);
  signal = beRes.signal!;

  // 2. Partial close via reply
  const partialRes = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '102',
      replyToTelegramMessageId: '100',
      content: 'CLOSE 50%',
      messageAt: '2026-10-22T10:20:00.000Z',
    },
    [signal],
  );
  assert.equal(partialRes.action, 'updated');
  assert.equal(partialRes.signal?.lifecycleStatus, 'MODIFIED');
  assert.equal(partialRes.signal?.version, 3);
  signal = partialRes.signal!;

  // 3. Full close via reply
  const closeRes = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '103',
      replyToTelegramMessageId: '100',
      content: 'CLOSE NOW',
      messageAt: '2026-10-22T10:30:00.000Z',
    },
    [signal],
  );
  assert.equal(closeRes.action, 'updated');
  assert.equal(closeRes.signal?.lifecycleStatus, 'CLOSED');
  assert.equal(closeRes.signal?.version, 4);
  assert.deepEqual(closeRes.signal?.relatedMessageIds, ['100', '101', '102', '103']);
});

test('ContextResolver marks update AMBIGUOUS when multiple active signals match without reply-to', () => {
  const resolver = new SignalContextResolver();
  const signal1: StoredSignal = {
    id: 'sig-1',
    sourceId: 'src-1',
    rootMessageId: '100',
    rootTelegramMessageId: '100',
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340' },
    takeProfitLevels: ['2360'],
    lifecycleStatus: 'ACTIVE',
    version: 1,
    lastActionType: 'ENTRY',
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:00:00.000Z',
    relatedMessageIds: ['100'],
  };
  const signal2: StoredSignal = {
    ...signal1,
    id: 'sig-2',
    rootMessageId: '105',
    rootTelegramMessageId: '105',
    entrySpecification: { type: 'MARKET', price: '2345' },
    relatedMessageIds: ['105'],
  };

  const result = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '110',
      // No replyToTelegramMessageId!
      content: 'CLOSE NOW',
      messageAt: '2026-10-22T10:30:00.000Z',
    },
    [signal1, signal2],
  );

  assert.equal(result.action, 'ambiguous');
  assert.equal(result.observation.classification, 'AMBIGUOUS');
  assert.ok(result.reason?.includes('Multiple active candidate signals'));
});

test('ContextResolver rejects action on already CLOSED signal as AMBIGUOUS', () => {
  const resolver = new SignalContextResolver();
  const closedSignal: StoredSignal = {
    id: 'sig-1',
    sourceId: 'src-1',
    rootMessageId: '100',
    rootTelegramMessageId: '100',
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340' },
    takeProfitLevels: ['2360'],
    lifecycleStatus: 'CLOSED',
    version: 2,
    lastActionType: 'CLOSE',
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:10:00.000Z',
    relatedMessageIds: ['100'],
  };

  // CLOSE against already CLOSED
  const resultClose = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '101',
      replyToTelegramMessageId: '100',
      content: 'CLOSE NOW',
      messageAt: '2026-10-22T10:15:00.000Z',
    },
    [closedSignal],
  );
  assert.equal(resultClose.action, 'ambiguous');
  assert.ok(resultClose.reason?.includes('already CLOSED'));

  // CANCEL against already CLOSED
  const resultCancel = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '102',
      replyToTelegramMessageId: '100',
      content: 'CANCEL ORDER',
      messageAt: '2026-10-22T10:16:00.000Z',
    },
    [closedSignal],
  );
  assert.equal(resultCancel.action, 'ambiguous');
  assert.ok(resultCancel.reason?.includes('already CLOSED'));
});

test('ContextResolver rejects CLOSE and CANCEL against CANCELLED signals', () => {
  const resolver = new SignalContextResolver();
  const cancelledSignal: StoredSignal = {
    id: 'sig-cancelled',
    sourceId: 'src-1',
    rootMessageId: '200',
    rootTelegramMessageId: '200',
    instrument: 'EURUSD',
    direction: 'BUY',
    entrySpecification: { type: 'LIMIT', price: '1.0500' },
    takeProfitLevels: ['1.0600'],
    lifecycleStatus: 'CANCELLED',
    version: 2,
    lastActionType: 'CANCEL',
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:05:00.000Z',
    relatedMessageIds: ['200'],
  };

  const closeAttempt = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '201',
      replyToTelegramMessageId: '200',
      content: 'CLOSE NOW',
      messageAt: '2026-10-22T10:10:00.000Z',
    },
    [cancelledSignal],
  );
  assert.equal(closeAttempt.action, 'ambiguous');
  assert.ok(closeAttempt.reason?.includes('already CANCELLED'));

  const cancelAttempt = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '202',
      replyToTelegramMessageId: '200',
      content: 'CANCEL PENDING',
      messageAt: '2026-10-22T10:11:00.000Z',
    },
    [cancelledSignal],
  );
  assert.equal(cancelAttempt.action, 'ambiguous');
  assert.ok(cancelAttempt.reason?.includes('already CANCELLED'));
});

test('ContextResolver detects conflicting MODIFY_SL where new SL exceeds TP', () => {
  const resolver = new SignalContextResolver();
  const buySignal: StoredSignal = {
    id: 'sig-buy',
    sourceId: 'src-1',
    rootMessageId: '300',
    rootTelegramMessageId: '300',
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340' },
    takeProfitLevels: ['2360'],
    stopLoss: '2330',
    lifecycleStatus: 'ACTIVE',
    version: 1,
    lastActionType: 'ENTRY',
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:00:00.000Z',
    relatedMessageIds: ['300'],
  };

  // Modify SL to 2365 (higher than TP 2360!)
  const conflict = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '301',
      replyToTelegramMessageId: '300',
      content: 'UPDATE SL TO 2365',
      messageAt: '2026-10-22T10:15:00.000Z',
    },
    [buySignal],
  );

  assert.equal(conflict.action, 'ambiguous');
  assert.equal(conflict.observation.classification, 'AMBIGUOUS');
  assert.ok(conflict.reason?.includes('at or above take-profit'));
  // Ensure signal wasn't mutated
  assert.equal(buySignal.stopLoss, '2330');
});

test('ContextResolver handles missing entry and stop loss by setting status OBSERVED', () => {
  const resolver = new SignalContextResolver();
  const result = resolver.resolveMessage(
    {
      sourceId: 'src-1',
      telegramMessageId: '400',
      content: 'BUY XAUUSD',
      messageAt: '2026-10-22T10:00:00.000Z',
    },
    [],
  );

  assert.equal(result.action, 'created');
  assert.ok(result.signal);
  assert.equal(result.signal.lifecycleStatus, 'OBSERVED'); // Incomplete signal remains OBSERVED, not ACTIVE
  assert.equal(result.signal.entrySpecification.type, 'UNKNOWN');
  assert.equal(result.signal.stopLoss, undefined);
  assert.ok(result.observation.warnings.length >= 2);
});

