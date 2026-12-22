/**
 * One-minute price history from Tiingo, for working out signal results on demand. READ-ONLY.
 *
 * - Only symbol names and dates are sent.
 * - Bars are returned to the caller and not kept here: the free plan allows no storage of prices or
 *   of anything derived from them, beyond the calculation itself.
 * - Requests are capped per hour so the listener keeps some of the shared allowance (50/hour).
 */
import type { PriceBar } from '../../signal-engine/src/result-evaluator.js';
import { RATE_LIMIT_PAUSE_MS, type PriceFailure } from './tiingo-price-feed.js';

export type HistoryResult = { ok: true; bars: PriceBar[] } | { ok: false; reason: PriceFailure };

export interface PriceHistory {
  /** Bars for these UTC days ("2026-12-22"). */
  getBars(symbol: string, days: readonly string[]): Promise<HistoryResult>;
}

export const MAX_HISTORY_REQUESTS_PER_HOUR = 30;
/** Answers are cut off at some undocumented length; five full days came back whole when tested. */
const DAYS_PER_REQUEST = 4;
const DAY_MS = 86_400_000;

export interface TiingoPriceHistoryOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}

/** Groups days into [first, last] ranges of at most DAYS_PER_REQUEST consecutive days. */
export function dayRanges(days: readonly string[]): Array<[string, string]> {
  const ranges: Array<[string, string]> = [];
  let start = 0;
  for (const day of [...new Set(days)].sort()) {
    const at = Date.parse(day);
    const last = ranges.at(-1);
    if (last && at - Date.parse(last[1]) === DAY_MS && at - start < DAYS_PER_REQUEST * DAY_MS) last[1] = day;
    else {
      ranges.push([day, day]);
      start = at;
    }
  }
  return ranges;
}

export class TiingoPriceHistory implements PriceHistory {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private sent: number[] = [];
  private pausedUntil = 0;

  constructor(private readonly options: TiingoPriceHistoryOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async getBars(symbol: string, days: readonly string[]): Promise<HistoryResult> {
    if (!/^[A-Z]{6}$/.test(symbol)) return { ok: false, reason: 'UNSUPPORTED_SYMBOL' };
    const ranges = dayRanges(days);
    // Do not spend requests on a symbol that cannot be finished.
    this.sent = this.sent.filter((at) => this.now() - at < 3_600_000);
    if (this.now() < this.pausedUntil || this.sent.length + ranges.length > MAX_HISTORY_REQUESTS_PER_HOUR) return { ok: false, reason: 'RATE_LIMITED' };
    ranges.forEach(() => this.sent.push(this.now()));

    const answers = await Promise.all(ranges.map(([from, to]) => this.request(symbol, from, to)));
    const failed = answers.find((a): a is PriceFailure => typeof a === 'string');
    if (failed) return { ok: false, reason: failed };
    return { ok: true, bars: (answers as PriceBar[][]).flat() };
  }

  private async request(symbol: string, from: string, to: string): Promise<PriceBar[] | PriceFailure> {
    try {
      const url = `https://api.tiingo.com/tiingo/fx/${symbol.toLowerCase()}/prices?startDate=${from}&endDate=${to}&resampleFreq=1min`;
      const response = await this.fetch(url, {
        headers: { Authorization: `Token ${this.options.apiKey}`, Accept: 'application/json' },
        redirect: 'error', // never forward the key to another host
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
      });
      if (response.status === 401 || response.status === 403) return 'UNAUTHORIZED';
      if (response.status === 404) return 'UNSUPPORTED_SYMBOL';
      if (response.status === 429) {
        this.pausedUntil = this.now() + RATE_LIMIT_PAUSE_MS;
        return 'RATE_LIMITED';
      }
      if (!response.ok) return 'UNAVAILABLE';
      const body: unknown = await response.json().catch(() => undefined);
      if (!Array.isArray(body)) return 'INVALID_RESPONSE';
      const bars: PriceBar[] = [];
      for (const row of body as Array<Record<string, unknown> | null>) {
        const { open, high, low, close } = (row ?? {}) as Record<string, number>;
        const start = typeof row?.date === 'string' ? Date.parse(row.date) : Number.NaN;
        const valid = [start, open, high, low, close].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
          && low <= Math.min(open, close) && high >= Math.max(open, close);
        if (!valid) return 'INVALID_RESPONSE';
        bars.push({ start, open, high, low, close });
      }
      return bars;
    } catch {
      return 'UNAVAILABLE'; // no detail: network errors can carry request data
    }
  }
}
