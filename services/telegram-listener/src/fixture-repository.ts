import { randomUUID } from 'node:crypto';
import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { IngestedMessage, ObservatoryRepository, StoredMessage, StoredRevision, StoredSource } from './repository.js';

type FixtureState = { source: StoredSource; message: StoredMessage; revisions: StoredRevision[] };

/** In-memory repository used only for the explicitly selected synthetic-fixture mode. */
export class FixtureObservatoryRepository implements ObservatoryRepository {
  private readonly sources = new Map<string, StoredSource>();
  private readonly messages = new Map<string, FixtureState>();

  async upsertSource(source: SourceInput): Promise<StoredSource> {
    const existing = this.sources.get(source.telegramChatId);
    const now = new Date().toISOString();
    const saved: StoredSource = existing
      ? { ...existing, displayTitle: source.displayTitle, enabled: source.enabled, updatedAt: now }
      : { ...source, id: randomUUID(), createdAt: now, updatedAt: now };
    this.sources.set(source.telegramChatId, saved);
    return saved;
  }

  async ingest(event: TelegramMessageEvent): Promise<IngestedMessage | undefined> {
    const source = this.sources.get(event.sourceTelegramChatId);
    if (!source?.enabled) return undefined;
    const key = `${source.id}:${event.telegramMessageId}`;
    const existing = this.messages.get(key);
    if (event.kind === 'new' && existing) {
      return { message: existing.message, revision: existing.revisions.at(-1)!, operation: 'duplicate' };
    }
    if (event.kind === 'edit' && !existing) return undefined;
    const content = event.text ?? event.caption;
    if (event.kind === 'edit' && existing && existing.message.content === content && existing.message.editedAt === event.editedAt) {
      return { message: existing.message, revision: existing.revisions.at(-1)!, operation: 'duplicate' };
    }
    const now = new Date().toISOString();
    const message: StoredMessage = existing
      ? { ...existing.message, ...(content ? { content } : {}), ...(event.editedAt ? { editedAt: event.editedAt } : {}), ...(event.media ? { media: event.media } : {}), metadata: event.metadata ?? {} }
      : { id: randomUUID(), sourceId: source.id, telegramMessageId: event.telegramMessageId, ...(event.replyToTelegramMessageId ? { replyToTelegramMessageId: event.replyToTelegramMessageId } : {}), ...(content ? { content } : {}), messageAt: event.messageAt, ...(event.editedAt ? { editedAt: event.editedAt } : {}), ...(event.media ? { media: event.media } : {}), metadata: event.metadata ?? {}, receivedAt: now };
    const revision: StoredRevision = { messageId: message.id, revisionNumber: (existing?.revisions.length ?? 0) + 1, ...(content ? { content } : {}), ...(event.editedAt ? { editedAt: event.editedAt } : {}), createdAt: now };
    this.messages.set(key, { source, message, revisions: [...(existing?.revisions ?? []), revision] });
    return { message, revision, operation: existing ? 'edited' : 'inserted' };
  }

  async listMessages(limit: number): Promise<StoredMessage[]> {
    return [...this.messages.values()].map(({ message }) => message).sort((left, right) => right.messageAt.localeCompare(left.messageAt)).slice(0, limit);
  }
  async health(): Promise<boolean> { return true; }
  async close(): Promise<void> { /* No resources to release. */ }
}
