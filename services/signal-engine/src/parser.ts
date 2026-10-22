import type { SignalObservation } from '../../../packages/contracts/src/signal.js';

const price = '(\\d+(?:\\.\\d+)?)';
const directionPattern = /\b(BUY|SELL)\b(?:\s+(LIMIT|STOP))?\s+([A-Z][A-Z0-9._-]{2,15})\b(?:\s*@\s*(\d+(?:\.\d+)?))?/i;

function matchAll(text: string, expression: RegExp): string[] {
  return [...text.matchAll(expression)].map((match) => match[1]);
}

export function parseSignal(text: string | undefined, telegramMessageId: string): SignalObservation {
  const base: SignalObservation = {
    schemaVersion: 1, classification: 'UNCLASSIFIED', entry: { type: 'UNKNOWN' },
    takeProfits: [], warnings: [], parsingMethod: 'deterministic-v1',
    evidence: { telegramMessageId, spans: [] }
  };
  if (!text?.trim()) return { ...base, warnings: ['Message has no text or caption.'] };
  const signal = text.match(directionPattern);
  if (!signal) return { ...base, warnings: ['No supported entry instruction was found.'] };
  const [, rawDirection, rawType, instrument, entryPrice] = signal;
  const stopLoss = text.match(new RegExp(`\\bSL\\s*(?:@|:)?\\s*${price}\\b`, 'i'))?.[1];
  const takeProfits = matchAll(text, new RegExp(`\\bTP(?:[- ]?\\d+)?\\s*(?:@|:)?\\s*${price}\\b`, 'gi'));
  const type = rawType?.toUpperCase() as 'LIMIT' | 'STOP' | undefined;
  const warnings: string[] = [];
  if (entryPrice && !type) warnings.push('Entry price is present, but wording does not establish MARKET, LIMIT, or STOP.');
  if (!stopLoss) warnings.push('Stop-loss is not specified.');
  if (takeProfits.length === 0) warnings.push('Take-profit is not specified.');
  return {
    ...base, classification: 'OBSERVED', instrument: instrument.toUpperCase(), direction: rawDirection.toUpperCase() as 'BUY' | 'SELL',
    entry: { type: type ?? 'UNKNOWN', ...(entryPrice ? { price: entryPrice } : {}) }, stopLoss, takeProfits, warnings,
    evidence: { telegramMessageId, spans: [signal[0], ...(stopLoss ? [`SL ${stopLoss}`] : []), ...takeProfits.map((tp) => `TP ${tp}`)] }
  };
}
