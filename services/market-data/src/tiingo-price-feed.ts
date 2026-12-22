/**
 * Current forex and metal prices from Tiingo (docs/price-feed-comparison.md). READ-ONLY market data.
 *
 * - Only symbol names are sent: never message text, channel names or account details.
 * - Prices live in memory for a few seconds and must never be written to the database, a file or a
 *   log: Tiingo's Starter and Power terms do not allow storing them.
 * - A missing, stale or malformed price is reported as a reason, never replaced by a guess.
 * - The API key goes in the Authorization header, so it cannot appear in a URL or an error.
 */

export interface PriceQuote {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  /** When the provider last refreshed the price. */
  quotedAt: string;
  ageMs: number;
}

export type PriceFailure =
  | 'UNSUPPORTED_SYMBOL' | 'STALE' | 'UNAUTHORIZED' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'INVALID_RESPONSE';
export type PriceResult = { ok: true; quote: PriceQuote } | { ok: false; reason: PriceFailure; ageMs?: number };

export interface PriceFeed {
  getQuotes(symbols: readonly string[]): Promise<Map<string, PriceResult>>;
}

export interface TiingoPriceFeedOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Reuse a price for this long, so signals arriving together cost one request. */
  cacheMs?: number;
  /** A price older than this is STALE (closed market, or a delayed feed). */
  maxAgeMs?: number;
  timeoutMs?: number;
}

const ENDPOINT = 'https://api.tiingo.com/tiingo/fx/top';
/** After a rate-limit answer, wait before asking again. */
export const RATE_LIMIT_PAUSE_MS = 5 * 60_000;
/** Allowed clock difference before a timestamp from the future is rejected. */
const MAX_CLOCK_SKEW_MS = 5_000;

const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

export class TiingoPriceFeed implements PriceFeed {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly maxAgeMs: number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, { at: number; quote: PriceQuote }>();
  private pausedUntil = 0;

  constructor(private readonly options: TiingoPriceFeedOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.cacheMs = options.cacheMs ?? 3_000;
    this.maxAgeMs = options.maxAgeMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async getQuotes(symbols: readonly string[]): Promise<Map<string, PriceResult>> {
    const results = new Map<string, PriceResult>();
    const wanted: string[] = [];
    for (const symbol of new Set(symbols.map((s) => s.toUpperCase()))) {
      const cached = this.cache.get(symbol);
      if (!/^[A-Z]{6}$/.test(symbol)) results.set(symbol, { ok: false, reason: 'UNSUPPORTED_SYMBOL' });
      else if (cached && this.now() - cached.at < this.cacheMs) results.set(symbol, this.checkAge(cached.quote));
      else wanted.push(symbol);
    }
    if (wanted.length === 0) return results;

    const answer = await this.request(wanted);
    for (const symbol of wanted) {
      results.set(symbol, typeof answer === 'string' ? { ok: false, reason: answer } : this.read(symbol, answer));
    }
    return results;
  }

  private async request(symbols: string[]): Promise<unknown[] | PriceFailure> {
    if (this.now() < this.pausedUntil) return 'RATE_LIMITED';
    try {
      const response = await this.fetch(`${ENDPOINT}?tickers=${symbols.map((s) => s.toLowerCase()).join(',')}`, {
        headers: { Authorization: `Token ${this.options.apiKey}`, Accept: 'application/json' },
        redirect: 'error', // never forward the key to another host
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 401 || response.status === 403) return 'UNAUTHORIZED';
      if (response.status === 429) {
        this.pausedUntil = this.now() + RATE_LIMIT_PAUSE_MS;
        return 'RATE_LIMITED';
      }
      if (!response.ok) return 'UNAVAILABLE';
      const body: unknown = await response.json().catch(() => undefined);
      return Array.isArray(body) ? body : 'INVALID_RESPONSE';
    } catch {
      return 'UNAVAILABLE'; // no detail: network errors can carry request data
    }
  }

  private read(symbol: string, rows: unknown[]): PriceResult {
    const row = rows.find((r) => String((r as { ticker?: unknown } | null)?.ticker).toUpperCase() === symbol) as
      { bidPrice?: unknown; askPrice?: unknown; quoteTimestamp?: unknown } | undefined;
    if (!row) return { ok: false, reason: 'UNSUPPORTED_SYMBOL' };
    const { bidPrice: bid, askPrice: ask, quoteTimestamp } = row;
    const quotedAt = typeof quoteTimestamp === 'string' ? Date.parse(quoteTimestamp) : Number.NaN;
    if (!isPrice(bid) || !isPrice(ask) || ask < bid || Number.isNaN(quotedAt) || quotedAt - this.now() > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: 'INVALID_RESPONSE' };
    }
    const quote: PriceQuote = { symbol, bid, ask, mid: (bid + ask) / 2, quotedAt: new Date(quotedAt).toISOString(), ageMs: 0 };
    this.cache.set(symbol, { at: this.now(), quote });
    return this.checkAge(quote);
  }

  private checkAge(quote: PriceQuote): PriceResult {
    const ageMs = Math.max(0, this.now() - Date.parse(quote.quotedAt));
    return ageMs > this.maxAgeMs ? { ok: false, reason: 'STALE', ageMs } : { ok: true, quote: { ...quote, ageMs } };
  }
}
