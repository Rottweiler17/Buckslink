import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';

export interface PersistedMessage extends TelegramMessageEvent { revision: number; receivedAt: string }
export interface IngestionResult { accepted: boolean; reason?: 'source-not-allowlisted' | 'duplicate'; message?: PersistedMessage }

/** Test/demonstration adapter. Production requires the PostgreSQL migration in database/migrations. */
export class FixtureObservatory {
  private readonly sources = new Map<string, SourceInput>();
  private readonly messages = new Map<string, PersistedMessage>();

  configureSource(source: SourceInput): void { this.sources.set(source.telegramChatId, source); }
  ingest(event: TelegramMessageEvent): IngestionResult {
    const source = this.sources.get(event.sourceTelegramChatId);
    if (!source?.enabled) return { accepted: false, reason: 'source-not-allowlisted' };
    const key = `${event.sourceTelegramChatId}:${event.telegramMessageId}`;
    const existing = this.messages.get(key);
    if (event.kind === 'new' && existing) return { accepted: false, reason: 'duplicate', message: existing };
    if (event.kind === 'edit' && !existing) return { accepted: false, reason: 'duplicate' };
    const next: PersistedMessage = { ...event, revision: existing ? existing.revision + 1 : 1, receivedAt: new Date().toISOString() };
    this.messages.set(key, next);
    return { accepted: true, message: next };
  }
  listMessages(): PersistedMessage[] { return [...this.messages.values()].sort((a, b) => a.messageAt.localeCompare(b.messageAt)); }
}
