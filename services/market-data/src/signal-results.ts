/** Works out results for recent signals. Everything stays in memory; nothing is saved or logged. */
import { DEFAULT_ENTRY_STYLE, type EntryStyle, type StoredSignal } from '../../../packages/contracts/src/signal.js';
import type { ChannelResultSummary, SignalResult, SignalResultRow, SignalResultsResponse } from '../../../packages/contracts/src/signal-result.js';
import { ARRIVAL_WINDOW_MS, arrivalOrder, evaluateSignal, priceOnlyEntry, trackFromSignal, TRACKING_DAYS } from '../../signal-engine/src/result-evaluator.js';
import type { PriceHistory } from './tiingo-price-history.js';

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface ResultSource { id: string; displayTitle: string; entryStyle?: EntryStyle }

export async function buildSignalResults(input: {
  signals: readonly StoredSignal[];
  sources: readonly ResultSource[];
  history: PriceHistory;
  days: number;
  now?: number;
}): Promise<SignalResultsResponse> {
  const now = input.now ?? Date.now();
  const sources = new Map(input.sources.map((s) => [s.id, s]));
  const recent = input.signals
    .map((signal) => ({ signal, track: trackFromSignal(signal) }))
    .filter(({ track }) => track.postedAt <= now && now - track.postedAt <= input.days * DAY_MS)
    .sort((a, b) => b.track.postedAt - a.track.postedAt)
    .map((item) => ({ ...item, symbol: item.track.instrument?.toUpperCase().replace(/[._][A-Z]{1,4}$/, '') })); // broker suffix

  const bySymbol = new Map<string, typeof recent>();
  for (const item of recent) {
    if (item.symbol) bySymbol.set(item.symbol, [...(bySymbol.get(item.symbol) ?? []), item]);
  }

  const outcomes = new Map<string, SignalResult>();
  const entryOrders = new Map<string, 'LIMIT' | 'MARKET'>();
  const notChecked = (reason: string): SignalResult => ({ status: 'NOT_CHECKED', verdict: 'NONE', tpHits: 0, tpTotal: 0, reason });
  // One symbol at a time, so only one symbol's prices are in memory.
  for (const [symbol, items] of bySymbol) {
    // Without prices this shows only what is missing from the message, which saves pointless requests.
    const usable = items.filter(({ signal, track }) => {
      const dry = evaluateSignal(track, [], DEFAULT_ENTRY_STYLE, now);
      if (dry.status === 'NOT_CHECKED') outcomes.set(signal.id, dry);
      return dry.status !== 'NOT_CHECKED';
    });
    // LIMIT or MARKET can be answered even when the stop-loss or take-profit is missing.
    const priceOnly = items.flatMap(({ signal, track }) => {
      const stated = priceOnlyEntry(track);
      return stated ? [{ signal, stated }] : [];
    });
    if (usable.length === 0 && priceOnly.length === 0) continue;
    const days = new Set<string>();
    for (const { stated } of priceOnly) days.add(utcDay(stated.at)).add(utcDay(Math.min(now, stated.at + ARRIVAL_WINDOW_MS)));
    for (const { track } of usable) {
      const until = Math.min(now, track.postedAt + TRACKING_DAYS * DAY_MS);
      for (let at = Date.parse(utcDay(track.postedAt)); at <= until; at += DAY_MS) days.add(utcDay(at));
    }
    const answer = await input.history.getBars(symbol, [...days]);
    for (const { signal, track } of usable) {
      outcomes.set(signal.id, answer.ok
        ? evaluateSignal(track, answer.bars, sources.get(signal.sourceId)?.entryStyle ?? DEFAULT_ENTRY_STYLE, now)
        : notChecked(answer.reason));
    }
    for (const { signal, stated } of answer.ok ? priceOnly : []) {
      const order = arrivalOrder(stated, answer.ok ? answer.bars : [], sources.get(signal.sourceId)?.entryStyle ?? DEFAULT_ENTRY_STYLE);
      if (order) entryOrders.set(signal.id, order);
    }
  }

  const results = recent.map(({ signal, track }): SignalResultRow => ({
    signalId: signal.id, sourceId: signal.sourceId, postedAt: new Date(track.postedAt).toISOString(),
    instrument: signal.instrument, direction: signal.direction, sourceDeleted: signal.lifecycleStatus === 'SOURCE_DELETED', version: signal.version,
    ...(entryOrders.has(signal.id) ? { entryOrder: entryOrders.get(signal.id) } : {}),
    ...(outcomes.get(signal.id) ?? notChecked('INCOMPLETE')),
  }));
  return { checkedAt: new Date(now).toISOString(), days: input.days, trackingDays: TRACKING_DAYS, channels: summarize(results, sources), results };
}

function summarize(results: readonly SignalResultRow[], sources: ReadonlyMap<string, ResultSource>): ChannelResultSummary[] {
  const channels = new Map<string, ChannelResultSummary>();
  for (const row of results) {
    const channel = channels.get(row.sourceId)
      ?? { sourceId: row.sourceId, title: sources.get(row.sourceId)?.displayTitle ?? 'Unknown channel', signals: 0, wins: 0, losses: 0, running: 0, other: 0, countedR: 0 };
    channel.signals += 1;
    if (row.verdict === 'WIN') channel.wins += 1;
    else if (row.verdict === 'LOSS') channel.losses += 1;
    else if (row.status === 'OPEN' || row.status === 'WAITING') channel.running += 1;
    else channel.other += 1;
    if (row.resultR !== undefined) {
      channel.netR = Math.round(((channel.netR ?? 0) + row.resultR) * 100) / 100;
      channel.countedR += 1;
    }
    channels.set(row.sourceId, channel);
  }
  return [...channels.values()]
    .map((c) => (c.wins + c.losses > 0 ? { ...c, winRatePercent: Math.round((c.wins / (c.wins + c.losses)) * 100) } : c))
    .sort((a, b) => b.signals - a.signals);
}
