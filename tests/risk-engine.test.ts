import test from 'node:test';
import assert from 'node:assert/strict';
import { DeterministicRiskEvaluator } from '../services/risk-engine/src/risk-evaluator.js';
import type { SimulationAccountConfig, SimulationMarketContext, RiskEvaluationRequest } from '../packages/contracts/src/risk.js';

const defaultAccount: SimulationAccountConfig = {
  accountId: 'sim-acc-01',
  currency: 'USD',
  balance: 10000,
  equity: 10000,
  riskPerTrade: { mode: 'PERCENTAGE', value: 1.0 }, // 1.0% = $100
  maxRiskPerTradePercent: 2.0,
  maxOpenPositions: 5,
  currentOpenPositionsCount: 1,
  maxTotalExposureLots: 10.0,
  currentTotalExposureLots: 1.0,
  maxDailyLoss: { mode: 'PERCENTAGE', value: 4.0 }, // 4% = $400
  dailyRealizedLoss: 50,
  maxAllowedSpreadPips: 3.0,
  slippageTolerancePips: 1.0,
};

const defaultMarket: SimulationMarketContext = {
  currentSpreadPips: 1.5,
  estimatedSlippagePips: 0.0,
};

test('RiskEngine calculates exact hypothetical position size for XAUUSD', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00', // 10 points SL distance
    takeProfitLevels: ['2360.00'],
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'ACCEPTED');
  assert.equal(result.slDistancePoints, 10);
  assert.equal(result.cashRiskAtStake, 100); // 0.10 lots * 100 oz * 10 = $100
  assert.equal(result.hypotheticalPositionSizeLots, 0.1);
  assert.equal(result.rejectionReasons.length, 0);
});

test('RiskEngine calculates exact hypothetical position size for EURUSD', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'EURUSD',
    direction: 'BUY',
    entrySpecification: { type: 'LIMIT', price: '1.0500' },
    stopLoss: '1.0450', // 50 pips (0.0050)
    takeProfitLevels: ['1.0600'],
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'ACCEPTED');
  assert.equal(result.slDistancePips, 50);
  // $100 / (100,000 * 0.0050) = 0.20 lots
  assert.equal(result.hypotheticalPositionSizeLots, 0.2);
  assert.equal(result.cashRiskAtStake, 100);
});

test('RiskEngine strictly quantizes and rounds DOWN lots to avoid exceeding cash risk', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // 7 points distance on XAUUSD: $100 / (100 * 7) = 0.142857 lots
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2333.00',
    takeProfitLevels: ['2355.00'],
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'ACCEPTED');
  assert.equal(result.hypotheticalPositionSizeLots, 0.14); // Rounded down from 0.1428
  assert.ok(result.cashRiskAtStake <= 100, `Cash risk at stake ($${result.cashRiskAtStake}) must not exceed target ($100)`);
  assert.equal(result.cashRiskAtStake, 98.00); // 0.14 * 100 * 7 = $98.00
});

test('RiskEngine evaluates RANGE entry at worst-case boundary to protect risk budget', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // BUY range 2340-2342 with SL 2330
  // Worst-case entry for BUY is 2342 (widest distance: 12 points)
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: {
      type: 'RANGE',
      range: { min: '2340', max: '2342' },
    },
    stopLoss: '2330',
    takeProfitLevels: ['2360'],
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  // Range evaluation generates a warning, so decision is FLAGGED_FOR_REVIEW
  assert.equal(result.decision, 'FLAGGED_FOR_REVIEW');
  assert.equal(result.effectiveEntryPrice, 2342);
  assert.equal(result.slDistancePoints, 12);
  // $100 / (100 * 12) = 0.0833 -> 0.08 lots
  assert.equal(result.hypotheticalPositionSizeLots, 0.08);
  assert.ok(result.warnings.some((w) => w.includes('RANGE_ENTRY_EVALUATION')));
});

test('RiskEngine fails closed with REJECTED on missing stop-loss', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    // missing stopLoss!
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.equal(result.hypotheticalPositionSizeLots, 0);
  assert.ok(result.rejectionReasons.some((r) => r.includes('MISSING_STOP_LOSS')));
});

test('RiskEngine fails closed when stop-loss is on the wrong side of entry', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // BUY with SL higher than entry
  const buyInverted: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2345.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };
  const buyRes = evaluator.evaluate(buyInverted);
  assert.equal(buyRes.decision, 'REJECTED');
  assert.ok(buyRes.rejectionReasons.some((r) => r.includes('SL_ON_WRONG_SIDE_OF_ENTRY')));

  // SELL with SL lower than entry
  const sellInverted: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'SELL',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2335.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };
  const sellRes = evaluator.evaluate(sellInverted);
  assert.equal(sellRes.decision, 'REJECTED');
  assert.ok(sellRes.rejectionReasons.some((r) => r.includes('SL_ON_WRONG_SIDE_OF_ENTRY')));
});

test('RiskEngine enforces per-trade risk ceiling', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      riskPerTrade: { mode: 'PERCENTAGE', value: 3.5 }, // 3.5% requested
      maxRiskPerTradePercent: 2.0, // 2.0% ceiling
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('PER_TRADE_RISK_LIMIT_EXCEEDED')));
});

test('RiskEngine enforces maximum open positions limit', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      maxOpenPositions: 3,
      currentOpenPositionsCount: 3, // Already at maximum!
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('MAX_OPEN_POSITIONS_REACHED')));
});

test('RiskEngine enforces total exposure lot ceiling', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      maxTotalExposureLots: 1.05,
      currentTotalExposureLots: 1.00, // Sizing 0.10 lots would result in 1.10 > 1.05
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('TOTAL_EXPOSURE_LIMIT_EXCEEDED')));
});

test('RiskEngine enforces daily loss limit threshold', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // Max daily loss = $400. Already lost = $350. Sizing risk = $100 -> $450 exceeds $400.
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      dailyRealizedLoss: 350,
      maxDailyLoss: { mode: 'FIXED_AMOUNT', value: 400 },
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('TRADE_WOULD_BREACH_DAILY_LOSS_LIMIT')));
});

test('RiskEngine enforces spread ceiling constraint', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      maxAllowedSpreadPips: 2.0,
    },
    marketContext: {
      currentSpreadPips: 3.5, // 3.5 > 2.0 pips
    },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('SPREAD_EXCEEDS_LIMIT')));
});

test('RiskEngine rejects trade when calculated lot size is below instrument minimum', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // Small account with tiny risk: Balance $500, risk $1.00
  // Distance 100 points on XAUUSD: $1 / (100 * 100) = 0.0001 lots < 0.01 min lot
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2240.00',
    accountConfig: {
      ...defaultAccount,
      balance: 500,
      dailyRealizedLoss: 0,
      riskPerTrade: { mode: 'FIXED_AMOUNT', value: 1.0 },
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);

  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('LOT_SIZE_BELOW_MINIMUM')));
});

test('RiskEngine maintains deterministic reproducibility across multiple runs', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const baseline = evaluator.evaluate(request);
  for (let i = 0; i < 20; i++) {
    const run = evaluator.evaluate(request);
    assert.equal(run.decision, baseline.decision);
    assert.equal(run.hypotheticalPositionSizeLots, baseline.hypotheticalPositionSizeLots);
    assert.equal(run.cashRiskAtStake, baseline.cashRiskAtStake);
    assert.equal(run.slDistancePoints, baseline.slDistancePoints);
  }
});

test('RiskEngine rejects unsupported cross-currency conversions fail-closed', () => {
  const evaluator = new DeterministicRiskEvaluator();
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD', // quote currency USD
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: {
      ...defaultAccount,
      currency: 'EUR', // mismatch
    },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);
  assert.equal(result.decision, 'REJECTED');
  assert.equal(result.hypotheticalPositionSizeLots, 0);
  assert.ok(result.rejectionReasons.some((r) => r.includes('UNSUPPORTED_CURRENCY_CONVERSION')));
});

test('RiskEngine rejects non-finite and malformed numeric inputs fail-closed', () => {
  const evaluator = new DeterministicRiskEvaluator();

  // Test NaN balance
  const nanBalance = evaluator.evaluate({
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: { ...defaultAccount, balance: NaN },
    marketContext: { ...defaultMarket },
  });
  assert.equal(nanBalance.decision, 'REJECTED');
  assert.ok(nanBalance.rejectionReasons.some((r) => r.includes('INVALID_ACCOUNT_BALANCE')));

  // Test Infinity entry price
  const infEntry = evaluator.evaluate({
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: 'Infinity' },
    stopLoss: '2330.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  });
  assert.equal(infEntry.decision, 'REJECTED');
  assert.ok(infEntry.rejectionReasons.some((r) => r.includes('MALFORMED_ENTRY_PRICE')));

  // Test NaN spread
  const nanSpread = evaluator.evaluate({
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00',
    accountConfig: { ...defaultAccount },
    marketContext: { currentSpreadPips: NaN },
  });
  assert.equal(nanSpread.decision, 'REJECTED');
  assert.ok(nanSpread.rejectionReasons.some((r) => r.includes('MALFORMED_SPREAD')));
});

test('RiskEngine evaluates SELL range at worst-case entry and flags for review', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // SELL range 2340-2342 with SL 2350
  // Worst-case entry for SELL is range min (2340) because distance to SL (2350) is 10 points (vs 8 points if entry were 2342)
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'SELL',
    entrySpecification: {
      type: 'RANGE',
      range: { min: '2340.00', max: '2342.00' },
    },
    stopLoss: '2350.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);
  assert.equal(result.decision, 'FLAGGED_FOR_REVIEW');
  assert.equal(result.effectiveEntryPrice, 2340);
  assert.equal(result.slDistancePoints, 10);
  // Target cash risk $100 / (100 * 10) = 0.10 lots
  assert.equal(result.hypotheticalPositionSizeLots, 0.1);
  assert.ok(result.warnings.some((w) => w.includes('RANGE_ENTRY_EVALUATION')));
});

test('RiskEngine rejects SELL range when stop-loss is inside or below range', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // SELL range 2340-2342 with SL 2341 (inside range!)
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'SELL',
    entrySpecification: {
      type: 'RANGE',
      range: { min: '2340.00', max: '2342.00' },
    },
    stopLoss: '2341.00',
    accountConfig: { ...defaultAccount },
    marketContext: { ...defaultMarket },
  };

  const result = evaluator.evaluate(request);
  assert.equal(result.decision, 'REJECTED');
  assert.ok(result.rejectionReasons.some((r) => r.includes('SL_INSIDE_OR_BELOW_ENTRY_RANGE')));
});

test('RiskEngine warns and flags for review when slippage expands potential loss beyond risk budget', () => {
  const evaluator = new DeterministicRiskEvaluator();
  // Request where target cash risk is $100 (0.10 lots on 10 pts distance)
  // With 2.0 pips slippage on XAUUSD (0.20 points), 0.10 * 100 * 10.20 = $102 > $100
  const request: RiskEvaluationRequest = {
    instrument: 'XAUUSD',
    direction: 'BUY',
    entrySpecification: { type: 'MARKET', price: '2340.00' },
    stopLoss: '2330.00', // 10 pts
    accountConfig: { ...defaultAccount, slippageTolerancePips: 5.0 },
    marketContext: { currentSpreadPips: 1.0, estimatedSlippagePips: 2.0 },
  };

  const result = evaluator.evaluate(request);
  assert.equal(result.decision, 'FLAGGED_FOR_REVIEW');
  assert.ok(result.warnings.some((w) => w.includes('SLIPPAGE_EXPOSURE_WARNING')));
});

