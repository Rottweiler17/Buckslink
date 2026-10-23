import type { Direction, EntrySpecification } from './signal.js';

export type RiskMode = 'PERCENTAGE' | 'FIXED_AMOUNT';

export interface SimulationAccountConfig {
  accountId: string;
  currency: string;
  balance: number;
  equity: number;
  riskPerTrade: {
    mode: RiskMode;
    value: number;
  };
  maxRiskPerTradePercent: number;
  maxOpenPositions: number;
  currentOpenPositionsCount: number;
  maxTotalExposureLots: number;
  currentTotalExposureLots: number;
  maxDailyLoss: {
    mode: RiskMode;
    value: number;
  };
  dailyRealizedLoss: number;
  maxAllowedSpreadPips: number;
  slippageTolerancePips: number;
}

export interface InstrumentSpecification {
  symbol: string;
  quoteCurrency: string;
  contractSize: number;
  pipSize: number;
  pipValuePerStandardLot: number;
  minLotSize: number;
  maxLotSize: number;
  lotStep: number;
}

export interface SimulationMarketContext {
  currentSpreadPips: number;
  estimatedSlippagePips?: number;
  currentMarketPrice?: number;
}

export type RiskDecision = 'ACCEPTED' | 'REJECTED' | 'FLAGGED_FOR_REVIEW';

export interface RiskEvaluationRequest {
  instrument: string;
  direction: Direction;
  entrySpecification: EntrySpecification;
  stopLoss?: string;
  takeProfitLevels?: string[];
  accountConfig: SimulationAccountConfig;
  marketContext: SimulationMarketContext;
  instrumentSpec?: InstrumentSpecification;
}

export interface RiskEvaluationResult {
  decision: RiskDecision;
  hypotheticalPositionSizeLots: number;
  effectiveEntryPrice: number;
  stopLossPrice: number;
  slDistancePoints: number;
  slDistancePips: number;
  cashRiskAtStake: number;
  riskPercentageOfBalance: number;
  rejectionReasons: string[];
  warnings: string[];
  auditDetails: {
    rawCalculatedLots: number;
    quantizedLots: number;
    accountBalance: number;
    targetCashRisk: number;
    perTradeRiskPercent: number;
    postTradeTotalExposureLots: number;
    postTradePositionsCount: number;
    postTradeDailyLossRisk: number;
    spreadPips: number;
    slippagePips: number;
    evaluatedAt: string;
  };
}
