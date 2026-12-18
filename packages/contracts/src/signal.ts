export type Direction = 'BUY' | 'SELL';
export type EntryType = 'MARKET' | 'LIMIT' | 'STOP' | 'RANGE' | 'UNKNOWN';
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

