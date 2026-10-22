import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';

export interface StoredSource extends SourceInput { id: string; createdAt: string; updatedAt: string }
export interface StoredMessage {
  id: string;
  sourceId: string;
  telegramMessageId: string;
  replyToTelegramMessageId?: string;
  content?: string;
  messageAt: string;
  editedAt?: string;
  media?: { kind: string; reference: string };
  metadata: Record<string, string | number | boolean | null>;
  receivedAt: string;
}
export interface StoredRevision { messageId: string; revisionNumber: number; content?: string; editedAt?: string; createdAt: string }
export interface IngestedMessage { message: StoredMessage; revision: StoredRevision; operation: 'inserted' | 'edited' | 'duplicate' }

export interface ObservatoryRepository {
  upsertSource(source: SourceInput): Promise<StoredSource>;
  ingest(event: TelegramMessageEvent): Promise<IngestedMessage | undefined>;
  listMessages(limit: number): Promise<StoredMessage[]>;
  health(): Promise<boolean>;
  close(): Promise<void>;
}
