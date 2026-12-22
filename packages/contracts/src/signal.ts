export type Direction = 'BUY' | 'SELL';
/**
 * AT_PRICE: the message states a price but no MARKET/LIMIT/STOP wording (e.g. "SELL AUDJPY @ 104.440").
 * The order type is decided by the channel's entry style (entry-resolver.ts), not by the parser.
 */
export type EntryType = 'MARKET' | 'LIMIT' | 'STOP' | 'RANGE' | 'AT_PRICE' | 'UNKNOWN';

/**
 * Per-channel interpretation of AT_PRICE entries (owner decision, 2026-12-21).
 * PRICE_RELATIVE: SELL above / BUY below the current price -> LIMIT at the entry, otherwise MARKET.
 * ALWAYS_MARKET: the channel means "enter now"; the stated price is informational.
 */
export type EntryStyle = 'PRICE_RELATIVE' | 'ALWAYS_MARKET';
export const ENTRY_STYLES: readonly EntryStyle[] = ['PRICE_RELATIVE', 'ALWAYS_MARKET'];
export const DEFAULT_ENTRY_STYLE: EntryStyle = 'PRICE_RELATIVE';

/** How an entry becomes an order type. UNRESOLVED: the rule needs a current price that is not available. */
export interface EntryResolution {
  style: EntryStyle;
  orderType: 'MARKET' | 'LIMIT' | 'STOP' | 'RANGE' | 'UNRESOLVED';
  /** Order price for LIMIT/STOP (the entry), or the current price used for MARKET when known. */
  price?: string;
  /** True when the message's own wording set the type, so the channel style did not apply. */
  explicit: boolean;
  /** Plain-language explanation for the dashboard. */
  rule: string;
  /** Set when this was decided from the live price as the signal arrived. */
  decidedAt?: string;
}

/**
 * The saved outcome for one AT_PRICE signal, decided once when it arrived. Must never hold the market
 * price itself: the price provider's terms do not allow storing it.
 */
export interface EntryDecision {
  orderType: 'MARKET' | 'LIMIT' | 'UNRESOLVED';
  style: EntryStyle;
  decidedAt: string;
  /** Price provider asked, if one was needed. */
  provider?: string;
  /** Why it is UNRESOLVED: SIGNAL_TOO_OLD, or a price feed reason such as STALE. */
  reason?: string;
}
export type SignalClassification = 'OBSERVED' | 'UNCLASSIFIED' | 'AMBIGUOUS';
export type SignalLifecycleStatus =
  | 'OBSERVED'
  | 'ACTIVE'
  | 'MODIFIED'
  | 'CLOSED'
  | 'CANCELLED'
  | 'AMBIGUOUS'
  | 'UNCLASSIFIED'
  /** The root Telegram message was deleted at its source (retention policy R4; migration 007). Terminal. */
  | 'SOURCE_DELETED';

export type SignalActionType =
  | 'ENTRY'
  | 'MODIFY_SL'
  | 'MODIFY_TP'
  | 'BREAKEVEN'
  | 'PARTIAL_CLOSE'
  | 'CLOSE'
  | 'CANCEL'
  | 'STATUS_UPDATE';

export interface PriceRange {
  min: string;
  max: string;
}

export interface EntrySpecification {
  type: EntryType;
  price?: string;
  range?: PriceRange;
  decision?: EntryDecision;
}

export interface SignalAction {
  type: SignalActionType;
  parameters?: {
    price?: string;
    percentage?: number;
    targetIndex?: number;
    explanation?: string;
  };
}

export interface SignalObservation {
  schemaVersion: 1;
  classification: SignalClassification;
  instrument?: string;
  direction?: Direction;
  entry: EntrySpecification;
  stopLoss?: string;
  takeProfits: string[];
  action?: SignalAction;
  warnings: string[];
  parsingMethod: 'deterministic-v1';
  evidence: { telegramMessageId: string; spans: string[] };
  inferred?: Record<string, string | number | boolean>;
  ambiguityReasons?: string[];
}

export interface SignalRevisionRecord {
  id: string;
  signalId: string;
  revisionNumber: number;
  sourceMessageId: string;
  telegramMessageId: string;
  actionType: SignalActionType;
  structuredInterpretation: SignalObservation;
  uncertainty: {
    warnings: string[];
    ambiguityReasons?: string[];
  };
  explanation: string;
  createdAt: string;
}

export interface StoredSignal {
  id: string;
  sourceId: string;
  rootMessageId: string;
  rootTelegramMessageId: string;
  instrument?: string;
  direction?: Direction;
  entrySpecification: EntrySpecification;
  stopLoss?: string;
  takeProfitLevels: string[];
  lifecycleStatus: SignalLifecycleStatus;
  version: number;
  lastActionType: SignalActionType;
  createdAt: string;
  updatedAt: string;
  relatedMessageIds: string[];
  revisions?: SignalRevisionRecord[];
}

