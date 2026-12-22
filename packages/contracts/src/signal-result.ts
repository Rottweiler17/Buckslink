/**
 * Hypothetical results: what a signal would have done, worked out on demand from price history.
 * Never saved (the price provider's free plan forbids keeping prices or anything derived from them)
 * and never an order.
 */
export type SignalResultStatus =
  | 'WAITING' // limit/stop entry not reached yet
  | 'OPEN'
  | 'TP_HIT' // every take-profit reached
  | 'SL_HIT'
  | 'CLOSED_BY_CHANNEL'
  | 'CANCELLED'
  | 'NOT_FILLED' // entry never reached inside the tracking window
  | 'EXPIRED' // still open when the tracking window ended
  | 'UNCLEAR' // one minute touched both sides, so the order of events is unknown
  | 'NOT_CHECKED';

/** WIN: the first take-profit was reached before the stop-loss. NONE: does not count either way. */
export type SignalVerdict = 'WIN' | 'LOSS' | 'NONE';

export interface SignalResult {
  status: SignalResultStatus;
  verdict: SignalVerdict;
  tpHits: number;
  tpTotal: number;
  enteredAt?: string;
  finishedAt?: string;
  /** Why it was NOT_CHECKED, or a code that explains the status. */
  reason?: string;
  /** Price data was missing for a while, so a touch could have been missed. */
  dataGap?: boolean;
}

export interface SignalResultRow extends SignalResult {
  signalId: string;
  sourceId: string;
  postedAt: string;
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  sourceDeleted: boolean;
  /** Which version of the signal this describes, so a result is not shown on a later edit. */
  version: number;
  /** LIMIT or MARKET for a price-only entry, from the price in the first minutes after it was posted. */
  entryOrder?: 'LIMIT' | 'MARKET';
}

export interface ChannelResultSummary {
  sourceId: string;
  title: string;
  signals: number;
  wins: number;
  losses: number;
  /** Still waiting or open. */
  running: number;
  /** Everything that counts neither way. */
  other: number;
  /** wins / (wins + losses), in percent. Absent when nothing has finished. */
  winRatePercent?: number;
}

export interface SignalResultsResponse {
  checkedAt: string;
  days: number;
  trackingDays: number;
  channels: ChannelResultSummary[];
  results: SignalResultRow[];
}
