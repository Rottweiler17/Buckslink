export type Direction = 'BUY' | 'SELL';
export type EntryType = 'MARKET' | 'LIMIT' | 'STOP' | 'UNKNOWN';
export type SignalClassification = 'OBSERVED' | 'UNCLASSIFIED' | 'AMBIGUOUS';

export interface SignalObservation {
  schemaVersion: 1;
  classification: SignalClassification;
  instrument?: string;
  direction?: Direction;
  entry: { type: EntryType; price?: string };
  stopLoss?: string;
  takeProfits: string[];
  warnings: string[];
  parsingMethod: 'deterministic-v1';
  evidence: { telegramMessageId: string; spans: string[] };
}
