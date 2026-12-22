/**
 * Works out what a signal would have done, from one-minute price bars. Pure and deterministic:
 * no network, storage or orders.
 *
 * Rules (docs/signal-results-report.md):
 * - Only bars that start at or after the message count, so nothing is credited from before it.
 * - An edit or update applies from the first bar after it was posted. An entry changed after the
 *   signal was already filled is ignored: a later edit cannot rewrite history.
 * - If one bar touches both the stop-loss and the next take-profit, the order is unknown: UNCLEAR.
 * - Bars are mid prices, so the spread is not included.
 * - R: equal parts per take-profit; parts not at target exit at the stop, or at the price when closed or expired.
 */
import { DEFAULT_ENTRY_STYLE, type Direction, type EntrySpecification, type EntryStyle, type StoredSignal, type TargetChange } from '../../../packages/contracts/src/signal.js';
import type { SignalResult, SignalResultStatus, SignalVerdict } from '../../../packages/contracts/src/signal-result.js';
import { resolveEntryOrder } from './entry-resolver.js';
import { applyTargetChanges } from './update-parser.js';

export interface PriceBar {
  /** Start of the minute, epoch milliseconds. */
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** What the channel said, and when. Only the fields present change. */
export interface SignalChange {
  at: number;
  direction?: Direction;
  entry?: EntrySpecification;
  stopLoss?: string;
  takeProfits?: string[];
  /** New targets from an update; those already reached stay reached. */
  targets?: TargetChange[];
  breakeven?: boolean;
  close?: boolean;
  cancel?: boolean;
}

export interface SignalTrack {
  postedAt: number;
  instrument?: string;
  /** Set when an edit changed the symbol: one price series cannot answer that. */
  instrumentChanged: boolean;
  /** The first change is the signal itself. */
  changes: SignalChange[];
}

export const TRACKING_DAYS = 7;
const DAY_MS = 86_400_000;
const GAP_MS = 3 * 3_600_000;

/** Rebuilds the signal's history from its revisions, so later edits apply only from when they were made. */
export function trackFromSignal(signal: StoredSignal): SignalTrack {
  const revisions = [...(signal.revisions ?? [])].sort((a, b) => a.revisionNumber - b.revisionNumber);
  if (revisions.length === 0) {
    return {
      postedAt: Date.parse(signal.createdAt), instrument: signal.instrument, instrumentChanged: false,
      changes: [{ at: Date.parse(signal.createdAt), direction: signal.direction, entry: signal.entrySpecification, stopLoss: signal.stopLoss, takeProfits: signal.takeProfitLevels }],
    };
  }
  let instrument: string | undefined;
  let instrumentChanged = false;
  const changes = revisions.map((revision): SignalChange => {
    const said = revision.structuredInterpretation;
    const at = Date.parse(revision.createdAt);
    const targets = said.action?.parameters?.targets;
    switch (revision.actionType) {
      case 'ENTRY': {
        if (instrument && said.instrument && said.instrument !== instrument) instrumentChanged = true;
        instrument ??= said.instrument;
        return {
          at, direction: said.direction, entry: said.entry,
          stopLoss: said.stopLoss, ...(said.takeProfits.length > 0 ? { takeProfits: said.takeProfits } : {}),
        };
      }
      case 'MODIFY_SL': return { at, stopLoss: said.action?.parameters?.price, targets };
      case 'MODIFY_TP': return { at, targets };
      case 'BREAKEVEN': return { at, breakeven: true, targets };
      case 'CLOSE': return { at, close: true };
      case 'CANCEL': return { at, cancel: true };
      default: return { at };
    }
  });
  return { postedAt: changes[0].at, instrument: instrument ?? signal.instrument, instrumentChanged, changes };
}

const level = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** True when prices are missing for hours outside the weekend close. */
function hasGap(bars: readonly PriceBar[], from: number, to: number): boolean {
  const isGap = (a: number, b: number): boolean => {
    const day = new Date(a);
    // The market is closed from Friday evening to Sunday evening (UTC, with room for clock changes).
    const saturday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + (day.getUTCDay() === 0 ? -1 : 6 - day.getUTCDay()));
    const closed = Math.max(0, Math.min(b, saturday + 2 * DAY_MS) - Math.max(a, saturday - 4 * 3_600_000));
    return b - a - closed > GAP_MS;
  };
  let previous = from;
  for (const bar of bars) {
    if (isGap(previous, bar.start)) return true;
    previous = bar.start;
  }
  return isGap(previous, to);
}

export function evaluateSignal(track: SignalTrack, allBars: readonly PriceBar[], style: EntryStyle = DEFAULT_ENTRY_STYLE, now: number = Date.now()): SignalResult {
  const endAt = track.postedAt + TRACKING_DAYS * DAY_MS;
  const until = Math.min(now, endAt);
  const bars = allBars.filter((b) => b.start >= track.postedAt && b.start < until).sort((a, b) => a.start - b.start);
  const changes = [...track.changes].sort((a, b) => a.at - b.at);

  let direction: Direction | undefined;
  let entry: EntrySpecification | undefined;
  let stopLoss: number | undefined;
  let targets: number[] = [];
  let breakeven = false;
  let filled: number | undefined; // sign-adjusted entry price
  let tpHits = 0;
  let risk: number | undefined; // entry to stop-loss, fixed at entry
  let lastPrice = 0; // sign-adjusted
  let enteredAt: string | undefined;

  // Working with a sign turns every SELL into a BUY, so each rule below is written once.
  const sign = (): number => (direction === 'SELL' ? -1 : 1);
  const isoAt = (ms: number): string => new Date(ms).toISOString();
  const finish = (status: SignalResultStatus, at?: number, reason?: string): SignalResult => {
    let verdict: SignalVerdict = 'NONE';
    if (tpHits > 0) verdict = 'WIN';
    else if (status === 'SL_HIT' && !breakeven && !(filled !== undefined && stopLoss !== undefined && sign() * stopLoss >= filled)) verdict = 'LOSS';
    let resultR: number | undefined;
    if (filled !== undefined && risk !== undefined && ['TP_HIT', 'SL_HIT', 'CLOSED_BY_CHANNEL', 'EXPIRED'].includes(status)) {
      const s = sign();
      // A price that opened beyond the stop exits there, not at the stop.
      const exit = status === 'SL_HIT' ? Math.min(s * stopLoss!, lastPrice) : lastPrice;
      const parts = targets.map((t, i) => (i < tpHits ? s * t : exit) - filled!);
      resultR = Math.round((parts.reduce((sum, p) => sum + p, 0) / parts.length / risk) * 100) / 100;
    }
    const gap = status !== 'NOT_CHECKED' && hasGap(bars.filter((b) => at === undefined || b.start <= at), track.postedAt, at ?? until);
    return {
      status, verdict, tpHits, tpTotal: targets.length,
      ...(enteredAt ? { enteredAt } : {}), ...(at !== undefined ? { finishedAt: isoAt(at) } : {}),
      ...(resultR !== undefined ? { resultR } : {}),
      ...(reason ? { reason } : {}), ...(gap ? { dataGap: true } : {}),
    };
  };

  const apply = (change: SignalChange): SignalResult | undefined => {
    if (change.cancel || change.close) {
      return filled !== undefined ? finish('CLOSED_BY_CHANNEL', change.at) : finish('CANCELLED', change.at);
    }
    if (filled === undefined) {
      direction = change.direction ?? direction;
      entry = change.entry ?? entry;
    }
    if (level(change.stopLoss) !== undefined) {
      stopLoss = level(change.stopLoss);
      breakeven = false;
    }
    if (change.takeProfits) {
      const s = sign();
      targets = change.takeProfits.map(level).filter((n): n is number => n !== undefined).sort((a, b) => s * (a - b));
    }
    if (change.targets) {
      const s = sign();
      const reached = targets.slice(0, tpHits);
      const next = applyTargetChanges(targets.map(String), change.targets);
      const unnumbered = change.targets.every((t) => t.index === undefined);
      // An unnumbered target replaces what is left; a numbered one may not touch a target already reached.
      const left = (unnumbered ? next : next.slice(tpHits)).map(level).filter((n): n is number => n !== undefined);
      targets = [...reached, ...left.sort((a, b) => s * (a - b))];
    }
    if (change.breakeven && filled !== undefined) {
      stopLoss = level(entry?.price) ?? sign() * filled;
      breakeven = true;
    }
    return undefined;
  };

  if (track.instrumentChanged) return finish('NOT_CHECKED', undefined, 'INSTRUMENT_CHANGED');
  let next = 0;
  for (; next < changes.length && changes[next].at <= track.postedAt; next += 1) apply(changes[next]);

  const missing = (): string | undefined => {
    if (!direction || !track.instrument || !entry) return 'INCOMPLETE';
    if (stopLoss === undefined) return 'NO_STOP_LOSS';
    if (targets.length === 0) return 'NO_TAKE_PROFIT';
    if (entry.type === 'UNKNOWN' && !entry.price) return 'NO_ENTRY';
    return undefined;
  };

  let missingReason = missing();
  for (const bar of bars) {
    lastPrice = sign() * bar.open;
    for (; next < changes.length && changes[next].at <= bar.start; next += 1) {
      const ended = apply(changes[next]);
      if (ended) return ended;
    }
    missingReason = missing();
    if (missingReason) continue; // an SL or TP may be added by a later edit

    const s = sign();
    const open = s * bar.open;
    lastPrice = open;
    const high = s === 1 ? bar.high : -bar.low;
    const low = s === 1 ? bar.low : -bar.high;
    const close = s * bar.close;
    const stop = s * stopLoss!;
    const goals = targets.map((t) => s * t);

    let filledInside: 'LIMIT' | 'STOP' | undefined; // filled part-way through this bar
    if (filled === undefined) {
      const order = pendingOrder(direction!, entry!, style, bar.open);
      if (!order) return finish('NOT_CHECKED', undefined, 'NO_ENTRY');
      if (order.kind === 'MARKET') filled = open;
      else {
        const wanted = s * order.price;
        const reached = order.kind === 'LIMIT' ? low <= wanted : high >= wanted;
        if (!reached) {
          // Fix the order type once: a price-only limit must not turn into a market order later.
          entry = { ...entry!, type: order.kind, price: String(order.price), range: undefined };
          continue;
        }
        const atOpen = order.kind === 'LIMIT' ? open <= wanted : open >= wanted;
        filled = atOpen ? open : wanted;
        if (!atOpen) filledInside = order.kind;
      }
      enteredAt = isoAt(bar.start);
      if (stop >= filled || goals[0] <= filled) return finish('NOT_CHECKED', undefined, 'LEVELS_ALREADY_PASSED');
      risk = filled - stop;
    } else if (open <= stop) {
      return finish('SL_HIT', bar.start); // opened beyond the stop: nothing else could come first
    }
    while (tpHits < goals.length && filledInside === undefined && open >= goals[tpHits]) tpHits += 1;
    if (tpHits >= goals.length) return finish('TP_HIT', bar.start);

    // After a fill inside the bar, one extreme may have happened before it. The close is always after.
    const goal = goals[tpHits];
    const stopTouched = low <= stop;
    const goalTouched = high >= goal;
    const stopCertain = filledInside === 'STOP' ? close <= stop : stopTouched;
    const goalCertain = filledInside === 'LIMIT' ? close >= goal : goalTouched;
    if (stopTouched && goalTouched) return finish('UNCLEAR', bar.start, 'SAME_MINUTE');
    if ((stopTouched && !stopCertain) || (goalTouched && !goalCertain)) return finish('UNCLEAR', bar.start, 'ENTRY_MINUTE');
    if (stopTouched) return finish('SL_HIT', bar.start);
    if (goalTouched) {
      const reach = filledInside === 'LIMIT' ? close : high;
      while (tpHits < goals.length && reach >= goals[tpHits]) tpHits += 1;
      if (tpHits >= goals.length) return finish('TP_HIT', bar.start);
    }
    lastPrice = close;
  }

  // Updates posted after the last bar (for example while the market is closed).
  for (; next < changes.length && changes[next].at <= until; next += 1) {
    const ended = apply(changes[next]);
    if (ended) return ended;
  }
  missingReason = missing();
  if (missingReason) return finish('NOT_CHECKED', undefined, missingReason);
  if (now >= endAt) return finish(filled === undefined ? 'NOT_FILLED' : 'EXPIRED', endAt);
  return finish(filled === undefined ? 'WAITING' : 'OPEN');
}

/** A price later than this says nothing about the moment the signal was posted. */
export const ARRIVAL_WINDOW_MS = 5 * 60_000;

export interface PriceOnlyEntry { at: number; direction: Direction; entry: EntrySpecification }

/** The signal's current entry if it is a price without LIMIT/STOP/NOW wording, and when it was stated. */
export function priceOnlyEntry(track: SignalTrack): PriceOnlyEntry | undefined {
  let found: PriceOnlyEntry | undefined;
  for (const change of [...track.changes].sort((a, b) => a.at - b.at)) {
    if (!change.entry) continue;
    const { entry, direction = found?.direction } = change;
    const priceOnly = entry.type === 'AT_PRICE' || (entry.type === 'UNKNOWN' && entry.price !== undefined);
    if (!priceOnly || !direction) found = undefined;
    // An edit that leaves the entry alone keeps the original moment.
    else if (found?.entry.price !== entry.price || found?.direction !== direction) found = { at: change.at, direction, entry };
  }
  return found;
}

/** LIMIT or MARKET from the price just after the entry was stated. undefined: no price then, for example a closed market. */
export function arrivalOrder({ at, direction, entry }: PriceOnlyEntry, bars: readonly PriceBar[], style: EntryStyle): 'LIMIT' | 'MARKET' | undefined {
  const first = bars.reduce<PriceBar | undefined>((best, b) => (b.start >= at && b.start - at <= ARRIVAL_WINDOW_MS && (!best || b.start < best.start) ? b : best), undefined);
  if (!first) return undefined;
  const { orderType } = resolveEntryOrder({ direction, entry, style, currentPrice: first.open });
  return orderType === 'LIMIT' || orderType === 'MARKET' ? orderType : undefined;
}

function pendingOrder(direction: Direction, entry: EntrySpecification, style: EntryStyle, currentPrice: number):
  { kind: 'MARKET' } | { kind: 'LIMIT' | 'STOP'; price: number } | undefined {
  // The edge of a range that price reaches first.
  if (entry.type === 'RANGE') {
    const edge = level(direction === 'BUY' ? entry.range?.max : entry.range?.min);
    return edge === undefined ? undefined : { kind: 'LIMIT', price: edge };
  }
  const { orderType } = resolveEntryOrder({ direction, entry, style, currentPrice });
  if (orderType === 'MARKET') return { kind: 'MARKET' };
  const price = level(entry.price);
  if ((orderType === 'LIMIT' || orderType === 'STOP') && price !== undefined) return { kind: orderType, price };
  return undefined;
}
