/**
 * Decides LIMIT or MARKET for a price-only signal at the moment it arrives, from the live price and
 * the channel's entry style. INTERPRETATION ONLY: nothing here places, routes or sends an order.
 *
 * The returned decision is what gets saved. It never contains the market price (provider terms).
 * SELL is compared with the bid and BUY with the ask: the prices such an order would trade at.
 */
import type { Direction, EntryDecision, EntrySpecification, EntryStyle } from '../../../packages/contracts/src/signal.js';
import { resolveEntryOrder } from '../../signal-engine/src/entry-resolver.js';
import type { PriceFeed } from './tiingo-price-feed.js';

/** Older signals (for example recovered after downtime) are not decided: today's price says nothing about then. */
export const MAX_SIGNAL_AGE_MS = 2 * 60_000;

export interface EntryQuestion {
  instrument?: string;
  direction?: Direction;
  entry: EntrySpecification;
  style: EntryStyle;
  /** When the message was posted. */
  messageAt: string;
}

export interface EntryDecider {
  /** undefined: the message's own wording already set the order type, so there is nothing to decide. */
  decide(question: EntryQuestion): Promise<EntryDecision | undefined>;
}

export class LivePriceEntryDecider implements EntryDecider {
  constructor(private readonly feed: PriceFeed, private readonly provider: string, private readonly now: () => number = Date.now) {}

  async decide({ instrument, direction, entry, style, messageAt }: EntryQuestion): Promise<EntryDecision | undefined> {
    if (entry.type !== 'AT_PRICE' || !entry.price || !direction || !instrument) return undefined;
    const base = () => ({ style, decidedAt: new Date(this.now()).toISOString() });
    if (style === 'ALWAYS_MARKET') return { ...base(), orderType: 'MARKET' };
    if (!(this.now() - Date.parse(messageAt) <= MAX_SIGNAL_AGE_MS)) return { ...base(), orderType: 'UNRESOLVED', reason: 'SIGNAL_TOO_OLD' };

    const symbol = instrument.toUpperCase().replace(/[._][A-Z]{1,4}$/, ''); // broker suffix
    const result = (await this.feed.getQuotes([symbol])).get(symbol);
    if (!result?.ok) return { ...base(), orderType: 'UNRESOLVED', reason: result?.reason ?? 'UNAVAILABLE', provider: this.provider };
    const { orderType } = resolveEntryOrder({ direction, entry, style, currentPrice: direction === 'SELL' ? result.quote.bid : result.quote.ask });
    if (orderType !== 'LIMIT' && orderType !== 'MARKET') return undefined;
    return { ...base(), orderType, provider: this.provider };
  }
}
