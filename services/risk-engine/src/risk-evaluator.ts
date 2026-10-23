import type {
  RiskEvaluationRequest,
  RiskEvaluationResult,
  RiskDecision,
} from '../../../packages/contracts/src/risk.js';
import { getInstrumentSpecification } from './instruments.js';

export class DeterministicRiskEvaluator {
  evaluate(request: RiskEvaluationRequest): RiskEvaluationResult {
    const rejectionReasons: string[] = [];
    const warnings: string[] = [];
    const now = new Date().toISOString();

    const { accountConfig, marketContext } = request;

    // 1. Account parameter sanity checks
    if (!accountConfig || typeof accountConfig.balance !== 'number' || !Number.isFinite(accountConfig.balance) || accountConfig.balance <= 0) {
      return this.failClosedResult('INVALID_ACCOUNT_BALANCE: Account balance must be a finite positive number.', now, request);
    }
    if (typeof accountConfig.equity !== 'number' || !Number.isFinite(accountConfig.equity) || accountConfig.equity <= 0) {
      return this.failClosedResult('INVALID_ACCOUNT_EQUITY: Account equity must be a finite positive number.', now, request);
    }
    if (typeof accountConfig.maxRiskPerTradePercent !== 'number' || !Number.isFinite(accountConfig.maxRiskPerTradePercent) || accountConfig.maxRiskPerTradePercent <= 0) {
      return this.failClosedResult('INVALID_MAX_RISK_PERCENT: Maximum risk per trade percent must be a finite positive number.', now, request);
    }
    if (typeof accountConfig.maxOpenPositions !== 'number' || !Number.isFinite(accountConfig.maxOpenPositions) || accountConfig.maxOpenPositions < 1) {
      return this.failClosedResult('INVALID_MAX_OPEN_POSITIONS: Maximum open positions must be a finite integer >= 1.', now, request);
    }
    if (typeof accountConfig.maxTotalExposureLots !== 'number' || !Number.isFinite(accountConfig.maxTotalExposureLots) || accountConfig.maxTotalExposureLots <= 0) {
      return this.failClosedResult('INVALID_MAX_TOTAL_EXPOSURE: Maximum total exposure lots must be a finite positive number.', now, request);
    }

    // 2. Instrument specification resolution & currency compatibility
    const instrumentSpec = request.instrumentSpec ?? getInstrumentSpecification(request.instrument);
    if (!instrumentSpec) {
      return this.failClosedResult(`UNKNOWN_INSTRUMENT: Instrument '${request.instrument}' is not configured in specifications.`, now, request);
    }

    const accountCurrency = (accountConfig.currency ?? 'USD').trim().toUpperCase();
    const quoteCurrency = (instrumentSpec.quoteCurrency ?? 'USD').trim().toUpperCase();
    if (accountCurrency !== quoteCurrency) {
      rejectionReasons.push(`UNSUPPORTED_CURRENCY_CONVERSION: Account currency '${accountCurrency}' does not match instrument quote currency '${quoteCurrency}'. Cross-currency conversion is not supported without live exchange rate feeds.`);
    }

    // 3. Entry price resolution (handles explicit price or worst-case range)
    let effectiveEntryPrice: number | undefined;
    let rangeBounds: { min: number; max: number } | undefined;

    if (request.entrySpecification.type === 'RANGE' && request.entrySpecification.range) {
      const min = Number(request.entrySpecification.range.min);
      const max = Number(request.entrySpecification.range.max);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0 || min > max) {
        rejectionReasons.push('MALFORMED_ENTRY_RANGE: Entry range bounds must be finite positive numbers with min <= max.');
      } else {
        rangeBounds = { min, max };
        // Worst-case entry for risk sizing:
        // BUY: Buying at range max produces the widest SL distance (highest risk).
        // SELL: Selling at range min produces the widest SL distance (highest risk).
        effectiveEntryPrice = request.direction === 'BUY' ? max : min;
        warnings.push(`RANGE_ENTRY_EVALUATION: Evaluated at worst-case entry ${effectiveEntryPrice} (range: ${min}-${max}) to protect risk ceiling.`);
      }
    } else if (request.entrySpecification.price) {
      const parsedPrice = Number(request.entrySpecification.price);
      if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
        rejectionReasons.push('MALFORMED_ENTRY_PRICE: Entry price must be a finite positive numeric value.');
      } else {
        effectiveEntryPrice = parsedPrice;
      }
    } else if (marketContext.currentMarketPrice && Number.isFinite(marketContext.currentMarketPrice) && marketContext.currentMarketPrice > 0) {
      effectiveEntryPrice = marketContext.currentMarketPrice;
      warnings.push(`MARKET_ENTRY_EVALUATION: Entry price evaluated at current quote price ${effectiveEntryPrice}.`);
    } else {
      rejectionReasons.push('MISSING_ENTRY_PRICE: Neither signal entry price, valid range, nor current market price was provided.');
    }

    // 4. Stop-loss validation & directional sanity
    let stopLossPrice: number | undefined;
    if (!request.stopLoss || request.stopLoss.trim() === '') {
      rejectionReasons.push('MISSING_STOP_LOSS: Trading without a predefined stop loss is strictly prohibited by risk policy.');
    } else {
      const parsedSl = Number(request.stopLoss);
      if (!Number.isFinite(parsedSl) || parsedSl <= 0) {
        rejectionReasons.push('MALFORMED_STOP_LOSS: Stop loss must be a finite positive numeric value.');
      } else {
        stopLossPrice = parsedSl;
      }
    }

    if (effectiveEntryPrice !== undefined && stopLossPrice !== undefined) {
      if (request.direction === 'BUY') {
        if (rangeBounds && stopLossPrice >= rangeBounds.min) {
          rejectionReasons.push(`SL_INSIDE_OR_ABOVE_ENTRY_RANGE: For a BUY trade with entry range [${rangeBounds.min}-${rangeBounds.max}], stop-loss (${stopLossPrice}) must be strictly below the range min (${rangeBounds.min}).`);
        } else if (stopLossPrice >= effectiveEntryPrice) {
          rejectionReasons.push(`SL_ON_WRONG_SIDE_OF_ENTRY: For a BUY trade, stop-loss (${stopLossPrice}) must be strictly below entry price (${effectiveEntryPrice}).`);
        }
      } else if (request.direction === 'SELL') {
        if (rangeBounds && stopLossPrice <= rangeBounds.max) {
          rejectionReasons.push(`SL_INSIDE_OR_BELOW_ENTRY_RANGE: For a SELL trade with entry range [${rangeBounds.min}-${rangeBounds.max}], stop-loss (${stopLossPrice}) must be strictly above the range max (${rangeBounds.max}).`);
        } else if (stopLossPrice <= effectiveEntryPrice) {
          rejectionReasons.push(`SL_ON_WRONG_SIDE_OF_ENTRY: For a SELL trade, stop-loss (${stopLossPrice}) must be strictly above entry price (${effectiveEntryPrice}).`);
        }
      }
    }

    // 5. Spread constraint check
    if (!Number.isFinite(marketContext.currentSpreadPips) || marketContext.currentSpreadPips < 0) {
      rejectionReasons.push('MALFORMED_SPREAD: Market spread must be a non-negative finite number.');
    } else if (marketContext.currentSpreadPips > accountConfig.maxAllowedSpreadPips) {
      rejectionReasons.push(`SPREAD_EXCEEDS_LIMIT: Current spread (${marketContext.currentSpreadPips} pips) exceeds maximum allowed spread (${accountConfig.maxAllowedSpreadPips} pips).`);
    }

    // 6. Max open positions check
    if (accountConfig.currentOpenPositionsCount >= accountConfig.maxOpenPositions) {
      rejectionReasons.push(`MAX_OPEN_POSITIONS_REACHED: Currently open positions (${accountConfig.currentOpenPositionsCount}) equals or exceeds maximum allowed (${accountConfig.maxOpenPositions}).`);
    }

    // 7. Daily loss limit check
    const maxDailyLossAmount = accountConfig.maxDailyLoss.mode === 'PERCENTAGE'
      ? accountConfig.balance * (accountConfig.maxDailyLoss.value / 100)
      : accountConfig.maxDailyLoss.value;

    if (accountConfig.dailyRealizedLoss >= maxDailyLossAmount) {
      rejectionReasons.push(`DAILY_LOSS_LIMIT_BREACHED: Already realized loss ($${accountConfig.dailyRealizedLoss.toFixed(2)}) has reached or exceeded daily limit ($${maxDailyLossAmount.toFixed(2)}).`);
    }

    // If prices or directional validity failed, fail closed immediately
    if (!effectiveEntryPrice || !stopLossPrice || rejectionReasons.some((r) => r.includes('SL_ON_WRONG_SIDE') || r.includes('MALFORMED') || r.includes('MISSING'))) {
      return {
        decision: 'REJECTED',
        hypotheticalPositionSizeLots: 0,
        effectiveEntryPrice: effectiveEntryPrice ?? 0,
        stopLossPrice: stopLossPrice ?? 0,
        slDistancePoints: 0,
        slDistancePips: 0,
        cashRiskAtStake: 0,
        riskPercentageOfBalance: 0,
        rejectionReasons,
        warnings,
        auditDetails: {
          rawCalculatedLots: 0,
          quantizedLots: 0,
          accountBalance: accountConfig.balance,
          targetCashRisk: 0,
          perTradeRiskPercent: 0,
          postTradeTotalExposureLots: accountConfig.currentTotalExposureLots,
          postTradePositionsCount: accountConfig.currentOpenPositionsCount,
          postTradeDailyLossRisk: accountConfig.dailyRealizedLoss,
          spreadPips: marketContext.currentSpreadPips,
          slippagePips: marketContext.estimatedSlippagePips ?? 0,
          evaluatedAt: now,
        },
      };
    }

    // 8. Distance and Sizing Calculations
    const slDistancePoints = Number(Math.abs(effectiveEntryPrice - stopLossPrice).toFixed(8));
    const slDistancePips = Number((slDistancePoints / instrumentSpec.pipSize).toFixed(2));

    if (slDistancePoints <= 0) {
      rejectionReasons.push('ZERO_RISK_DISTANCE: Entry price and stop-loss cannot be identical.');
      return this.failClosedResult('ZERO_RISK_DISTANCE: Entry and stop loss are identical.', now, request);
    }

    // Calculate Target Cash Risk
    let targetCashRisk: number;
    let perTradeRiskPercent: number;

    if (accountConfig.riskPerTrade.mode === 'PERCENTAGE') {
      perTradeRiskPercent = accountConfig.riskPerTrade.value;
      targetCashRisk = accountConfig.balance * (perTradeRiskPercent / 100);
    } else {
      targetCashRisk = accountConfig.riskPerTrade.value;
      perTradeRiskPercent = (targetCashRisk / accountConfig.balance) * 100;
    }

    // Per-trade hard ceiling enforcement
    if (perTradeRiskPercent > accountConfig.maxRiskPerTradePercent) {
      rejectionReasons.push(`PER_TRADE_RISK_LIMIT_EXCEEDED: Requested risk (${perTradeRiskPercent.toFixed(2)}%) exceeds configured hard maximum (${accountConfig.maxRiskPerTradePercent.toFixed(2)}%).`);
    }

    // Trade daily loss breach check
    if (accountConfig.dailyRealizedLoss + targetCashRisk > maxDailyLossAmount) {
      rejectionReasons.push(`TRADE_WOULD_BREACH_DAILY_LOSS_LIMIT: Potential loss ($${targetCashRisk.toFixed(2)}) plus today's realized loss ($${accountConfig.dailyRealizedLoss.toFixed(2)}) would exceed daily limit ($${maxDailyLossAmount.toFixed(2)}).`);
    }

    // Position Size Formula: CashRisk = Lots * contractSize * slDistancePoints
    // Lots = CashRisk / (contractSize * slDistancePoints)
    const rawCalculatedLots = targetCashRisk / (instrumentSpec.contractSize * slDistancePoints);

    // Quantize to lotStep: ALWAYS floor down to never exceed cash risk limit
    const stepDecimals = Math.max(0, Math.round(-Math.log10(instrumentSpec.lotStep)));
    const EPSILON = 1e-9;
    const steps = Math.floor((rawCalculatedLots + EPSILON) / instrumentSpec.lotStep);
    let quantizedLots = Number((steps * instrumentSpec.lotStep).toFixed(stepDecimals));

    if (quantizedLots < instrumentSpec.minLotSize) {
      rejectionReasons.push(`LOT_SIZE_BELOW_MINIMUM: Calculated size (${quantizedLots} lots) is below instrument minimum (${instrumentSpec.minLotSize} lots). Executing minimum lot would exceed the risk budget.`);
    }

    if (quantizedLots > instrumentSpec.maxLotSize) {
      quantizedLots = instrumentSpec.maxLotSize;
      warnings.push(`LOT_SIZE_CAPPED_AT_MAXIMUM: Calculated lot size exceeded instrument maximum and was capped at ${instrumentSpec.maxLotSize} lots.`);
    }

    // Total Exposure Check
    const postTradeExposure = Number((accountConfig.currentTotalExposureLots + quantizedLots).toFixed(2));
    if (postTradeExposure > accountConfig.maxTotalExposureLots) {
      rejectionReasons.push(`TOTAL_EXPOSURE_LIMIT_EXCEEDED: Resulting total exposure (${postTradeExposure} lots) would exceed limit (${accountConfig.maxTotalExposureLots} lots).`);
    }

    // Slippage Check
    if (marketContext.estimatedSlippagePips && marketContext.estimatedSlippagePips > accountConfig.slippageTolerancePips) {
      warnings.push(`SLIPPAGE_EXCEEDS_TOLERANCE: Estimated slippage (${marketContext.estimatedSlippagePips} pips) exceeds tolerance threshold (${accountConfig.slippageTolerancePips} pips).`);
    }

    // Slippage Risk Expansion Check: verify if adverse fill can cause loss to exceed risk budget
    const estimatedSlippagePips = marketContext.estimatedSlippagePips ?? 0;
    if (estimatedSlippagePips > 0 && quantizedLots > 0) {
      const estimatedSlippagePoints = estimatedSlippagePips * instrumentSpec.pipSize;
      const potentialLossWithSlippage = Number((quantizedLots * instrumentSpec.contractSize * (slDistancePoints + estimatedSlippagePoints)).toFixed(2));
      if (potentialLossWithSlippage > targetCashRisk) {
        warnings.push(`SLIPPAGE_EXPOSURE_WARNING: Potential loss with estimated slippage ($${potentialLossWithSlippage.toFixed(2)}) may exceed nominal cash risk budget ($${targetCashRisk.toFixed(2)}).`);
      }
    }

    // Calculate actual risk at stake with quantized lot size
    const actualCashRiskAtStake = Number((quantizedLots * instrumentSpec.contractSize * slDistancePoints).toFixed(2));
    const actualRiskPercent = Number(((actualCashRiskAtStake / accountConfig.balance) * 100).toFixed(4));

    // Decision Logic
    let decision: RiskDecision = 'ACCEPTED';
    let finalLots = quantizedLots;

    if (rejectionReasons.length > 0) {
      decision = 'REJECTED';
      finalLots = 0; // Fail closed: zero lot size on rejection
    } else if (warnings.length > 0) {
      decision = 'FLAGGED_FOR_REVIEW';
    }

    return {
      decision,
      hypotheticalPositionSizeLots: finalLots,
      effectiveEntryPrice,
      stopLossPrice,
      slDistancePoints,
      slDistancePips,
      cashRiskAtStake: decision === 'REJECTED' ? 0 : actualCashRiskAtStake,
      riskPercentageOfBalance: decision === 'REJECTED' ? 0 : actualRiskPercent,
      rejectionReasons,
      warnings,
      auditDetails: {
        rawCalculatedLots: Number(rawCalculatedLots.toFixed(4)),
        quantizedLots,
        accountBalance: accountConfig.balance,
        targetCashRisk: Number(targetCashRisk.toFixed(2)),
        perTradeRiskPercent: Number(perTradeRiskPercent.toFixed(2)),
        postTradeTotalExposureLots: postTradeExposure,
        postTradePositionsCount: accountConfig.currentOpenPositionsCount + (decision === 'REJECTED' ? 0 : 1),
        postTradeDailyLossRisk: Number((accountConfig.dailyRealizedLoss + actualCashRiskAtStake).toFixed(2)),
        spreadPips: marketContext.currentSpreadPips,
        slippagePips: marketContext.estimatedSlippagePips ?? 0,
        evaluatedAt: now,
      },
    };
  }

  private failClosedResult(reason: string, evaluatedAt: string, request: RiskEvaluationRequest): RiskEvaluationResult {
    return {
      decision: 'REJECTED',
      hypotheticalPositionSizeLots: 0,
      effectiveEntryPrice: 0,
      stopLossPrice: 0,
      slDistancePoints: 0,
      slDistancePips: 0,
      cashRiskAtStake: 0,
      riskPercentageOfBalance: 0,
      rejectionReasons: [reason],
      warnings: [],
      auditDetails: {
        rawCalculatedLots: 0,
        quantizedLots: 0,
        accountBalance: request.accountConfig?.balance ?? 0,
        targetCashRisk: 0,
        perTradeRiskPercent: 0,
        postTradeTotalExposureLots: request.accountConfig?.currentTotalExposureLots ?? 0,
        postTradePositionsCount: request.accountConfig?.currentOpenPositionsCount ?? 0,
        postTradeDailyLossRisk: request.accountConfig?.dailyRealizedLoss ?? 0,
        spreadPips: request.marketContext?.currentSpreadPips ?? 0,
        slippagePips: request.marketContext?.estimatedSlippagePips ?? 0,
        evaluatedAt,
      },
    };
  }
}
