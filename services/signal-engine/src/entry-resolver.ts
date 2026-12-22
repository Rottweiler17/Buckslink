/**
 * Per-channel entry resolution (owner decision, 2026-12-21). Pure and deterministic.
 *
 * Decides how a signal's entry would become an order type. It only INTERPRETS: BucksLink is
 * read-only and nothing here places, routes or sends an order (AGENTS.md).
 *
 * PRICE_RELATIVE (default), for AT_PRICE entries:
 *   SELL: entry above the current price -> SELL LIMIT at the entry; otherwise MARKET.
 *   BUY:  entry below the current price -> BUY LIMIT at the entry; otherwise MARKET.
 * ALWAYS_MARKET: every AT_PRICE entry is MARKET; the stated price is informational.
 * Explicit wording in the message (MARKET/NOW, LIMIT, STOP, a range) always wins over the style.
 */
import {
  DEFAULT_ENTRY_STYLE,
  type Direction,
  type EntryDecision,
  type EntryResolution,
  type EntrySpecification,
  type EntryStyle,
} from '../../../packages/contracts/src/signal.js';

export interface ResolveEntryInput {
  direction?: Direction;
  entry: EntrySpecification;
  style?: EntryStyle;
  /** Current market price of the symbol, when known (no live feed yet: simulation input only). */
  currentPrice?: number;
}

const positive = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

export function resolveEntryOrder(input: ResolveEntryInput): EntryResolution {
  const style = input.style ?? DEFAULT_ENTRY_STYLE;
  const { direction } = input;
  // Signals stored before AT_PRICE existed (2026-12-21) have type UNKNOWN with a price: same meaning.
  const entry: EntrySpecification = input.entry.type === 'UNKNOWN' && input.entry.price ? { ...input.entry, type: 'AT_PRICE' } : input.entry;
  const current = positive(input.currentPrice) ? input.currentPrice : undefined;

  switch (entry.type) {
    case 'MARKET':
      return { style, orderType: 'MARKET', ...(current !== undefined ? { price: String(current) } : {}), explicit: true, rule: 'The message says to enter at market.' };
    case 'LIMIT':
      return { style, orderType: 'LIMIT', ...(entry.price ? { price: entry.price } : {}), explicit: true, rule: `The message says ${direction ?? ''} LIMIT${entry.price ? ` at ${entry.price}` : ''}.`.replace('  ', ' ') };
    case 'STOP':
      return { style, orderType: 'STOP', ...(entry.price ? { price: entry.price } : {}), explicit: true, rule: `The message says ${direction ?? ''} STOP${entry.price ? ` at ${entry.price}` : ''}.`.replace('  ', ' ') };
    case 'RANGE':
      return { style, orderType: 'RANGE', explicit: true, rule: entry.range ? `The message gives an entry range ${entry.range.min}–${entry.range.max}.` : 'The message gives an entry range.' };
    case 'UNKNOWN':
      return { style, orderType: 'UNRESOLVED', explicit: false, rule: 'No entry price or order type was given.' };
    case 'AT_PRICE':
      break;
  }

  const entryPrice = Number(entry.price);
  if (!direction || !positive(entryPrice)) {
    return { style, orderType: 'UNRESOLVED', explicit: false, rule: 'The entry price or direction could not be read.' };
  }

  if (style === 'ALWAYS_MARKET') {
    return {
      style,
      orderType: 'MARKET',
      ...(current !== undefined ? { price: String(current) } : {}),
      explicit: false,
      rule: `This channel's style is "always market": enter at market; the stated ${entry.price} is informational.`,
    };
  }

  // PRICE_RELATIVE
  const limitSide = direction === 'SELL' ? 'above' : 'below';
  const rule = `${direction} LIMIT at ${entry.price} if the current price is ${direction === 'SELL' ? 'below' : 'above'} it; otherwise ${direction} at market.`;
  if (current === undefined) {
    return { style, orderType: 'UNRESOLVED', explicit: false, rule: `Needs the current price: ${rule}` };
  }
  const isLimit = direction === 'SELL' ? entryPrice > current : entryPrice < current;
  if (isLimit) {
    return { style, orderType: 'LIMIT', price: entry.price, explicit: false, rule: `Entry ${entry.price} is ${limitSide} the current price ${current}: ${direction} LIMIT at ${entry.price}.` };
  }
  return {
    style,
    orderType: 'MARKET',
    price: String(current),
    explicit: false,
    rule: `Entry ${entry.price} is ${entryPrice === current ? 'at' : direction === 'SELL' ? 'below' : 'above'} the current price ${current}: ${direction} at market.`,
  };
}

const UNRESOLVED_REASONS: Record<string, string> = {
  SIGNAL_TOO_OLD: 'the signal was already more than 2 minutes old when it was read',
  STALE: 'the live price was out of date (the market may be closed)',
  UNSUPPORTED_SYMBOL: 'the price provider does not cover this symbol',
  RATE_LIMITED: "the price provider's request limit was reached",
  UNAUTHORIZED: 'the price provider rejected the API key',
};

/** What the dashboard shows for a stored signal: the decision made on arrival if there is one, otherwise the rule. */
export function describeStoredEntry(input: { direction?: Direction; entry: EntrySpecification; style?: EntryStyle }): EntryResolution {
  const decision: EntryDecision | undefined = input.entry.decision;
  const { direction, entry } = input;
  if (!decision || !direction || !entry.price) return resolveEntryOrder(input);
  if (decision.orderType === 'UNRESOLVED') {
    const { rule } = resolveEntryOrder({ direction, entry, style: decision.style });
    const why = UNRESOLVED_REASONS[decision.reason ?? ''] ?? 'the live price was not available';
    return { style: decision.style, orderType: 'UNRESOLVED', explicit: false, decidedAt: decision.decidedAt, rule: `Not decided: ${why}. ${rule.replace('Needs the current price: ', 'Rule: ')}` };
  }
  if (decision.orderType === 'LIMIT') {
    const side = direction === 'SELL' ? 'above' : 'below';
    return { style: decision.style, orderType: 'LIMIT', price: entry.price, explicit: false, decidedAt: decision.decidedAt, rule: `The entry was ${side} the market price when the signal arrived.` };
  }
  const why = decision.style === 'ALWAYS_MARKET'
    ? `This channel's style is "always market"; the stated ${entry.price} is informational.`
    : `The entry was not ${direction === 'SELL' ? 'above' : 'below'} the market price when the signal arrived.`;
  return { style: decision.style, orderType: 'MARKET', explicit: false, decidedAt: decision.decidedAt, rule: why };
}
