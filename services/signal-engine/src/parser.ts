import type {
  Direction,
  EntrySpecification,
  PriceRange,
  SignalAction,
  SignalObservation,
} from '../../../packages/contracts/src/signal.js';

const priceRegex = '(\\d+(?:\\.\\d+)?)';
/** Rejects a number that is a distance or a percentage ("SL 40 pips", "risk 2%") or a target number ("TP1 HIT"), not a price. */
const notDistance = '(?![\\d.]*\\s*(?:PIPS?|POINTS?|PTS|HIT|REACHED|%))';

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

const currencyCodes = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'NOK', 'SEK', 'DKK', 'PLN', 'ZAR', 'MXN', 'TRY', 'CNH', 'XAU', 'XAG', 'BTC', 'ETH']);

/** A listed symbol or alias, or any pair of known codes; a broker suffix such as ".m" is allowed. */
function isKnownInstrument(raw: string): boolean {
  const symbol = normalizeInstrument(raw.replace(/[._][A-Za-z]{1,4}$/, ''));
  return knownInstruments.has(symbol)
    || (symbol.length === 6 && currencyCodes.has(symbol.slice(0, 3)) && currencyCodes.has(symbol.slice(3)));
}

/** Words that can follow BUY/SELL in capitals but are never a symbol. */
const notSymbols = new Set(['NOW', 'MARKET', 'LIMIT', 'STOP', 'LOSS', 'SL', 'TP', 'TAKE', 'PROFIT', 'ENTRY', 'PRICE', 'ZONE', 'AREA', 'AT', 'CMP', 'ORDER', 'SIGNAL', 'SETUP', 'TRADE', 'THE', 'OUR', 'VIP', 'AND', 'OR', 'BUY', 'SELL', 'AGAIN', 'MORE', 'ONLY']);

/** Writes prices and pairs one way: "2,650.50" -> "2650.50", "EUR/USD" -> "EURUSD", "#XAUUSD" -> "XAUUSD". */
function normalizeNotation(text: string): string {
  return text
    .replace(/(?<![\d.,])([1-9]\d{0,2}(?:,\d{3})+)(?!,?\d)/g, (match) => match.replace(/,/g, ''))
    .replace(/\b([A-Za-z]{3})\s?\/\s?([A-Za-z]{3})\b/g, (match, a: string, b: string) =>
      currencyCodes.has(a.toUpperCase()) && currencyCodes.has(b.toUpperCase()) ? `${a}${b}` : match)
    .replace(/[#$](?=[A-Za-z])/g, '');
}

type Modifier = 'MARKET' | 'LIMIT' | 'STOP';
interface EntryHeader {
  direction: Direction;
  instrument: string;
  modifier?: Modifier;
  /** Position just after the header: where an adjacent entry price would be. */
  end: number;
  span: string;
}

const modifierRegex = '(NOW|MARKET|CMP|LIMIT|STOP(?!\\s*-?\\s*LOSS))';
const symbolRegex = '([A-Za-z][A-Za-z0-9._]*[A-Za-z0-9])';

function toModifier(raw: string | undefined): Modifier | undefined {
  const upper = raw?.toUpperCase();
  if (!upper) return undefined;
  return upper === 'LIMIT' || upper === 'STOP' ? upper : 'MARKET';
}

/**
 * Finds "BUY [LIMIT] SYMBOL [NOW]" or "SYMBOL BUY [LIMIT]", or a direction whose symbol is on
 * another line. Trading words in ordinary chat ("sell the rumour", "we will buy gold later") are
 * rejected: a header needs an order type, an adjacent price or stated levels to back it up.
 */
function findEntryHeader(text: string, hasLevels: boolean): EntryHeader | undefined {
  const build = (match: RegExpMatchArray, rawDirection: string, rawSymbol: string, rawModifier: string | undefined): EntryHeader => ({
    direction: /^(?:BUY|LONG)$/i.test(rawDirection) ? 'BUY' : 'SELL',
    instrument: normalizeInstrument(rawSymbol),
    ...(rawModifier ? { modifier: toModifier(rawModifier) } : {}),
    end: match.index! + match[0].length,
    span: match[0],
  });
  const priceFollows = (header: EntryHeader) => adjacentPrice.test(text.slice(header.end));
  const backed = (header: EntryHeader) => hasLevels || header.modifier !== undefined || priceFollows(header);

  const directionFirst = new RegExp(`\\b(BUY|SELL|LONG|SHORT)(?:\\s+${modifierRegex})?\\s+${symbolRegex}\\b(?:\\s+${modifierRegex}\\b)?`, 'gi');
  const symbolFirst = new RegExp(`\\b${symbolRegex}[\\s:|-]+(BUY|SELL|LONG|SHORT)\\b(?:\\s+${modifierRegex}\\b)?`, 'gi');
  const directionMatches = [...text.matchAll(directionFirst)];

  for (const match of directionMatches) {
    if (!isKnownInstrument(match[3])) continue;
    const header = build(match, match[1], match[3], match[2] ?? match[4]);
    // "BUY GOLD" opening the message is an incomplete signal; the same words mid-sentence are chat.
    const opensMessage = /^(?:BUY|SELL)$/i.test(match[1]) && !/[A-Za-z0-9]/.test(text.slice(0, match.index));
    if (backed(header) || opensMessage) return header;
  }
  for (const match of text.matchAll(symbolFirst)) {
    if (!isKnownInstrument(match[1])) continue;
    const header = build(match, match[2], match[1], match[3]);
    if (backed(header)) return header;
  }
  if (!hasLevels && directionMatches.length === 0) return undefined;
  if (hasLevels) {
    const alone = text.match(new RegExp(`\\b(BUY|SELL)\\b(?:\\s+${modifierRegex}\\b)?`, 'i'));
    const symbol = findKnownInstrument(text);
    if (alone && symbol) return build(alone, alone[1], symbol, alone[2]);
  }
  // A symbol not in the list (e.g. a stock) must be written in capitals.
  for (const match of directionMatches) {
    const symbol = match[3];
    if (symbol.length < 3 || symbol !== symbol.toUpperCase() || notSymbols.has(symbol)) continue;
    const header = build(match, match[1], symbol, match[2] ?? match[4]);
    if (hasLevels || priceFollows(header)) return header;
  }
  return undefined;
}

function findKnownInstrument(text: string): string | undefined {
  for (const [word] of text.matchAll(/\b[A-Za-z][A-Za-z0-9._]*[A-Za-z0-9]\b/g)) {
    if (isKnownInstrument(word)) return normalizeInstrument(word);
  }
  return undefined;
}

const entryValue = `${priceRegex}\\b${notDistance}(?:[ \\t]*[-–—/][ \\t]*${priceRegex}\\b${notDistance})?`;
const adjacentPrice = new RegExp(`^[\\s:|]*(?:(?:AT|CMP|ENTRY|PRICE|ZONE|AREA|AROUND|NEAR|FROM)\\b[\\s:-]*)*[@:]?\\s*${entryValue}`, 'i');
const labelledPrice = new RegExp(`\\b(?:ENTRY|ENTER)(?:\\s+(?:PRICE|ZONE|AREA|POINT|LEVEL))?(?:\\s+AT)?\\s*[@:=-]*\\s*${entryValue}`, 'i');

/** The stated entry price or range: right after the header, or on its own "Entry:" line. */
function parseEntryValue(text: string, header: EntryHeader): { price: string; range?: PriceRange; span: string; unreadableRange?: boolean } | undefined {
  const match = text.slice(header.end).match(adjacentPrice) ?? text.match(labelledPrice);
  if (!match) return undefined;
  const price = match[1];
  let second = match[2];
  const span = match[0].trim();
  if (!second) return { price, span };
  // Shorthand: "2650-55" means 2650-2655.
  if (/^\d+$/.test(second) && /^\d+$/.test(price) && second.length < price.length) {
    second = price.slice(0, price.length - second.length) + second;
    if (Number(second) <= Number(price)) return { price, span, unreadableRange: true };
  }
  const [min, max] = Number(price) <= Number(second) ? [price, second] : [second, price];
  return { price, range: { min, max }, span };
}

function parseAction(text: string): { action: SignalAction; span: string } | undefined {
  if (/\b(?:MOVE\s+SL\s+TO\s+BREAKEVEN|MOVE\s+SL\s+TO\s+BE|SET\s+SL\s+TO\s+BE|SL\s+TO\s+ENTRY|SL\s+(?:TO\s+)?BE|BREAKEVEN|BE\s+NOW)\b/i.test(text)) {
    const span = text.match(/\b(?:MOVE\s+SL\s+TO\s+BREAKEVEN|MOVE\s+SL\s+TO\s+BE|SET\s+SL\s+TO\s+BE|SL\s+TO\s+ENTRY|SL\s+(?:TO\s+)?BE|BREAKEVEN|BE\s+NOW)\b/i)![0];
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

  const clean = normalizeNotation(text.trim());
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
  const potentialInstrument = findKnownInstrument(clean);

  const slMatch = clean.match(new RegExp(`\\b(?:SL|S/L|STOP\\s*-?\\s*LOSS)\\s*(?:@|:|=|-|AT\\b)?\\s*${priceRegex}\\b${notDistance}`, 'i'));
  // TP lines may number the target ("TP1: 2655") or list several ("TP 2640/2630").
  const tpRegex = new RegExp(`\\b(?:TP|T/P|TAKE\\s*-?\\s*PROFIT)(?:[- ]?[1-9]\\b(?!\\.\\d))?\\s*(?:@|:|=|-|AT\\b)?\\s*((?:${priceRegex}\\b${notDistance}(?:\\s*[/|,]\\s*\\d+(?:\\.\\d+)?\\b${notDistance})*)|OPEN\\b)`, 'gi');
  const tpMatches = [...clean.matchAll(tpRegex)];

  const header = findEntryHeader(clean, Boolean(slMatch) || tpMatches.length > 0);

  if (header) {
    const { direction, instrument, modifier } = header;
    spans.push(header.span);
    const warnings: string[] = [];
    const value = parseEntryValue(clean, header);
    if (value) spans.push(value.span);
    let entry: EntrySpecification;

    if (modifier === 'MARKET') {
      // "Now" wins; a stated price is informational.
      entry = { type: 'MARKET', ...(value ? { price: value.price } : {}) };
    } else if (modifier) {
      entry = { type: modifier, ...(value ? { price: value.price } : {}), ...(value?.range ? { range: value.range } : {}) };
      if (!value) warnings.push('Entry price or range is not specified.');
    } else if (value?.range) {
      entry = { type: 'RANGE', range: value.range };
    } else if (value) {
      // Price without order-type wording: the channel's entry style decides MARKET vs LIMIT
      // (entry-resolver.ts; owner decision 2026-12-21). Not a parsing defect, so no warning.
      entry = { type: 'AT_PRICE', price: value.price };
    } else {
      entry = { type: 'UNKNOWN' };
      warnings.push('Entry price or range is not specified.');
    }
    if (value?.unreadableRange) warnings.push('The entry range could not be read; only its first price is used.');

    const stopLoss = slMatch?.[1];
    if (slMatch) spans.push(slMatch[0]);
    if (!stopLoss) warnings.push('Stop-loss is not specified.');

    const takeProfits: string[] = [];
    for (const match of tpMatches) {
      takeProfits.push(...match[1].toUpperCase().split(/\s*[/|,]\s*/));
      spans.push(match[0]);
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

