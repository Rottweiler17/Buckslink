import type {
  Direction,
  EntrySpecification,
  PriceRange,
  SignalAction,
  SignalObservation,
} from '../../../packages/contracts/src/signal.js';

const priceRegex = '(\\d+(?:\\.\\d+)?)';
const priceRangeRegex = new RegExp(`\\b${priceRegex}\\s*[-–—/]\\s*${priceRegex}\\b`);

const instrumentAliases: Record<string, string> = {
  GOLD: 'XAUUSD',
  SILVER: 'XAGUSD',
  OIL: 'USOIL',
};

const knownInstruments = new Set([
  'XAUUSD', 'XAGUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'USDCAD',
  'AUDUSD', 'NZDUSD', 'USDCHF', 'EURGBP', 'EURJPY', 'GBPJPY',
  'US30', 'DJ30', 'NAS100', 'USTEC', 'SPX500', 'GER40', 'DAX',
  'BTCUSD', 'ETHUSD',
]);

function normalizeInstrument(raw: string): string {
  const upper = raw.toUpperCase();
  return instrumentAliases[upper] ?? upper;
}

function parseEntryRange(text: string): { range: PriceRange; span: string } | undefined {
  const match = text.match(priceRangeRegex);
  if (match && match[1] && match[2]) {
    const min = Number(match[1]) <= Number(match[2]) ? match[1] : match[2];
    const max = Number(match[1]) <= Number(match[2]) ? match[2] : match[1];
    return { range: { min, max }, span: match[0] };
  }
  return undefined;
}

function parseAction(text: string): { action: SignalAction; span: string } | undefined {
  if (/\b(?:MOVE\s+SL\s+TO\s+BREAKEVEN|MOVE\s+SL\s+TO\s+BE|SET\s+SL\s+TO\s+BE|SL\s+(?:TO\s+)?BE|BREAKEVEN|BE\s+NOW)\b/i.test(text)) {
    const span = text.match(/\b(?:MOVE\s+SL\s+TO\s+BREAKEVEN|MOVE\s+SL\s+TO\s+BE|SET\s+SL\s+TO\s+BE|SL\s+(?:TO\s+)?BE|BREAKEVEN|BE\s+NOW)\b/i)![0];
    return { action: { type: 'BREAKEVEN' }, span };
  }

  const modifySl = text.match(/\b(?:MOVE\s+SL\s+TO|UPDATE\s+SL(?:\s+TO)?|NEW\s+SL|SL\s+NOW)\s*(?:@|:)?\s*(\d+(?:\.\d+)?)\b/i);
  if (modifySl && modifySl[1]) {
    return { action: { type: 'MODIFY_SL', parameters: { price: modifySl[1] } }, span: modifySl[0] };
  }

  const partial = text.match(/\b(?:PARTIAL\s+CLOSE|CLOSE\s+HALF|CLOSE\s+(\d+)\s*%|TAKE\s+(?:HALF|(\d+)\s*%\s+PROFIT))/i);
  if (partial) {
    const pct = partial[1] ?? partial[2];
    const percentage = pct ? Number.parseInt(pct, 10) : 50;
    return { action: { type: 'PARTIAL_CLOSE', parameters: { percentage } }, span: partial[0] };
  }

  const closeMatch = text.match(/\b(?:CLOSE\s+NOW|CLOSE\s+ALL|FULL\s+CLOSE|EXIT\s+NOW|CLOSE\s+POSITION)\b/i);
  if (closeMatch) {
    return { action: { type: 'CLOSE' }, span: closeMatch[0] };
  }

  const cancelMatch = text.match(/\b(?:CANCEL\s+PENDING(?:\s+ORDER)?|CANCEL\s+ORDER|CANCEL\s+(?:BUY|SELL)|CANCEL)\b/i);
  if (cancelMatch) {
    return { action: { type: 'CANCEL' }, span: cancelMatch[0] };
  }

  const targetHit = text.match(/\b(?:TP\s*(\d+)\s+HIT|TARGET\s*(\d+)\s+(?:HIT|REACHED)|SL\s+HIT)\b/i);
  if (targetHit) {
    const idx = targetHit[1] ?? targetHit[2];
    const isSl = targetHit[0].toUpperCase().includes('SL');
    return {
      action: {
        type: 'STATUS_UPDATE',
        parameters: {
          targetIndex: idx ? Number.parseInt(idx, 10) : undefined,
          explanation: isSl ? 'Stop-loss hit' : `Take-profit ${idx ?? 1} hit`,
        },
      },
      span: targetHit[0],
    };
  }

  return undefined;
}

export function parseSignal(text: string | undefined, telegramMessageId: string): SignalObservation {
  const base: SignalObservation = {
    schemaVersion: 1,
    classification: 'UNCLASSIFIED',
    entry: { type: 'UNKNOWN' },
    takeProfits: [],
    warnings: [],
    parsingMethod: 'deterministic-v1',
    evidence: { telegramMessageId, spans: [] },
  };

  if (!text?.trim()) {
    return { ...base, warnings: ['Message has no text or caption.'] };
  }

  const clean = text.trim();
  const spans: string[] = [];

  // Check for contradictory directions in the same message
  const hasBuy = /\bBUY\b/i.test(clean);
  const hasSell = /\bSELL\b/i.test(clean);
  if (hasBuy && hasSell && /\b(BUY\s+OR\s+SELL|BUY\s*\/\s*SELL)\b/i.test(clean)) {
    return {
      ...base,
      classification: 'AMBIGUOUS',
      warnings: ['Contradictory directional instructions detected.'],
      ambiguityReasons: ['Contradictory directions detected (both BUY and SELL present).'],
      evidence: { telegramMessageId, spans: [clean.match(/\b(BUY\s+OR\s+SELL|BUY\s*\/\s*SELL)\b/i)![0]] },
    };
  }

  // Check if message is a follow-up action / update command
  const actionResult = parseAction(clean);
  const instrumentMatch = clean.match(/\b([A-Z]{3,8}(?:\/[A-Z]{3,8})?|[A-Z0-9._-]{2,15})\b/);
  const potentialInstrument = instrumentMatch && knownInstruments.has(normalizeInstrument(instrumentMatch[1]))
    ? normalizeInstrument(instrumentMatch[1])
    : undefined;

  // Pattern for entry signal: [BUY|SELL] [NOW|MARKET|LIMIT|STOP]? [INSTRUMENT]? ...
  const entryPattern = /\b(BUY|SELL)(?:\s+(NOW|MARKET|LIMIT|STOP))?\s+([A-Z][A-Z0-9._-]{2,15})\b(?:\s*@?\s*(\d+(?:\.\d+)?))?/i;
  const signalMatch = clean.match(entryPattern);

  if (signalMatch) {
    const [, rawDirection, rawModifier, rawInstrument, rawEntryPrice] = signalMatch;
    spans.push(signalMatch[0]);

    const direction: Direction = rawDirection.toUpperCase() as Direction;
    const instrument = normalizeInstrument(rawInstrument);
    const warnings: string[] = [];
    const modifier = rawModifier?.toUpperCase();

    // Check for range entry: e.g. BUY XAUUSD 2340-2342
    const rangeResult = parseEntryRange(clean);
    let entry: EntrySpecification;

    if (modifier === 'NOW' || modifier === 'MARKET') {
      entry = { type: 'MARKET', ...(rawEntryPrice ? { price: rawEntryPrice } : {}) };
    } else if (modifier === 'LIMIT') {
      entry = { type: 'LIMIT', ...(rawEntryPrice ? { price: rawEntryPrice } : {}) };
      if (!rawEntryPrice && !rangeResult) warnings.push('Entry price or range is not specified.');
    } else if (modifier === 'STOP') {
      entry = { type: 'STOP', ...(rawEntryPrice ? { price: rawEntryPrice } : {}) };
      if (!rawEntryPrice && !rangeResult) warnings.push('Entry price or range is not specified.');
    } else if (rangeResult) {
      entry = { type: 'RANGE', range: rangeResult.range };
      spans.push(rangeResult.span);
    } else if (rawEntryPrice) {
      // Price without order-type wording: the channel's entry style decides MARKET vs LIMIT
      // (entry-resolver.ts; owner decision 2026-12-21). Not a parsing defect, so no warning.
      entry = { type: 'AT_PRICE', price: rawEntryPrice };
    } else {
      entry = { type: 'UNKNOWN' };
      warnings.push('Entry price or range is not specified.');
    }

    // Stop loss
    const slMatch = clean.match(new RegExp(`\\b(?:SL|STOP\\s*LOSS)\\s*(?:@|:)?\\s*${priceRegex}\\b`, 'i'));
    const stopLoss = slMatch?.[1];
    if (slMatch) spans.push(slMatch[0]);
    if (!stopLoss) warnings.push('Stop-loss is not specified.');

    // Take profits: support multiple TP targets and "OPEN"
    const tpRegex = new RegExp(`\\b(?:TP(?:[- ]?[1-9]\\b)?|TAKE\\s*PROFIT(?:[- ]?[1-9]\\b)?)\\s*(?:@|:)?\\s*(${priceRegex}|OPEN)\\b`, 'gi');
    const tpMatches = [...clean.matchAll(tpRegex)];
    const takeProfits: string[] = [];
    for (const match of tpMatches) {
      if (match[1]) {
        takeProfits.push(match[1].toUpperCase());
        spans.push(match[0]);
      }
    }
    if (takeProfits.length === 0) warnings.push('Take-profit is not specified.');

    // Check for conflicting / inverted SL and TP values
    const ambiguityReasons: string[] = [];
    const firstTpNumeric = takeProfits.length > 0 && takeProfits[0] !== 'OPEN' ? Number(takeProfits[0]) : undefined;
    const slNumeric = stopLoss ? Number(stopLoss) : undefined;
    const entryNumeric = entry.price ? Number(entry.price) : undefined;

    if (direction === 'BUY') {
      if (slNumeric !== undefined && firstTpNumeric !== undefined && slNumeric >= firstTpNumeric) {
        ambiguityReasons.push(`Conflicting SL/TP: Stop-loss (${stopLoss}) is higher than or equal to take-profit (${takeProfits[0]}) on a BUY order.`);
      }
      if (entryNumeric !== undefined && slNumeric !== undefined && slNumeric >= entryNumeric) {
        warnings.push(`Conflicting values: For BUY, stop-loss (${stopLoss}) is at or above entry price (${entry.price}).`);
      }
    } else if (direction === 'SELL') {
      if (slNumeric !== undefined && firstTpNumeric !== undefined && slNumeric <= firstTpNumeric) {
        ambiguityReasons.push(`Conflicting SL/TP: Stop-loss (${stopLoss}) is lower than or equal to take-profit (${takeProfits[0]}) on a SELL order.`);
      }
      if (entryNumeric !== undefined && slNumeric !== undefined && slNumeric <= entryNumeric) {
        warnings.push(`Conflicting values: For SELL, stop-loss (${stopLoss}) is at or below entry price (${entry.price}).`);
      }
    }

    if (ambiguityReasons.length > 0) {
      return {
        schemaVersion: 1,
        classification: 'AMBIGUOUS',
        instrument,
        direction,
        entry,
        stopLoss,
        takeProfits,
        action: actionResult?.action,
        warnings: [...warnings, ...ambiguityReasons],
        ambiguityReasons,
        parsingMethod: 'deterministic-v1',
        evidence: { telegramMessageId, spans },
      };
    }

    return {
      schemaVersion: 1,
      classification: 'OBSERVED',
      instrument,
      direction,
      entry,
      stopLoss,
      takeProfits,
      action: actionResult?.action,
      warnings,
      parsingMethod: 'deterministic-v1',
      evidence: { telegramMessageId, spans },
    };
  }

  // If not a new entry signal, check if it's an action update
  if (actionResult) {
    spans.push(actionResult.span);
    const warnings: string[] = [];
    if (!potentialInstrument) {
      warnings.push('Action update does not specify an explicit instrument; relies on conversation context.');
    }
    return {
      schemaVersion: 1,
      classification: 'OBSERVED',
      instrument: potentialInstrument,
      entry: { type: 'UNKNOWN' },
      takeProfits: [],
      action: actionResult.action,
      warnings,
      parsingMethod: 'deterministic-v1',
      evidence: { telegramMessageId, spans },
    };
  }

  return {
    ...base,
    warnings: ['No supported entry or update instruction was found.'],
  };
}

