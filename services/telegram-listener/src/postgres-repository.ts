import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { IngestedMessage, ObservatoryRepository, StoredMessage, StoredSource } from './repository.js';

type DbSource = { id: string; telegram_chat_id: string; display_title: string; enabled: boolean; created_at: Date; updated_at: Date };
type DbMessage = { id: string; source_id: string; telegram_message_id: string; reply_to_telegram_message_id: string | null; content: string | null; message_at: Date; edited_at: Date | null; media_metadata: StoredMessage['media'] | null; raw_event_metadata: StoredMessage['metadata']; received_at: Date };

const iso = (value: Date): string => value.toISOString();
const sourceFromRow = (row: DbSource): StoredSource => ({ id: row.id, telegramChatId: row.telegram_chat_id, displayTitle: row.display_title, enabled: row.enabled, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) });
const messageFromRow = (row: DbMessage): StoredMessage => ({ id: row.id, sourceId: row.source_id, telegramMessageId: row.telegram_message_id, ...(row.reply_to_telegram_message_id ? { replyToTelegramMessageId: row.reply_to_telegram_message_id } : {}), ...(row.content ? { content: row.content } : {}), messageAt: iso(row.message_at), ...(row.edited_at ? { editedAt: iso(row.edited_at) } : {}), ...(row.media_metadata ? { media: row.media_metadata } : {}), metadata: row.raw_event_metadata, receivedAt: iso(row.received_at) });

/** PostgreSQL persistence adapter. It never contacts Telegram or a broker. */
export class PostgresObservatoryRepository implements ObservatoryRepository {
  private readonly pool: Pool;
  private readonly tables: Record<'sources' | 'messages' | 'revisions', string>;
  constructor(databaseUrl: string, schema = 'public') {
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Invalid PostgreSQL schema name.');
    const prefix = `"${schema}"`;
    this.tables = { sources: `${prefix}."telegram_sources"`, messages: `${prefix}."telegram_messages"`, revisions: `${prefix}."message_revisions"` };
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async upsertSource(source: { telegramChatId: string; displayTitle: string; enabled: boolean }): Promise<StoredSource> {
    const result = await this.pool.query<DbSource>(
      `INSERT INTO ${this.tables.sources} (id, telegram_chat_id, display_title, enabled)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (telegram_chat_id) DO UPDATE SET display_title = EXCLUDED.display_title, enabled = EXCLUDED.enabled, updated_at = now()
       RETURNING id, telegram_chat_id, display_title, enabled, created_at, updated_at`,
      [randomUUID(), source.telegramChatId, source.displayTitle, source.enabled]
    );
    return sourceFromRow(result.rows[0]);
  }

  async ingest(event: TelegramMessageEvent): Promise<IngestedMessage | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const source = await client.query<Pick<DbSource, 'id' | 'enabled'>>(`SELECT id, enabled FROM ${this.tables.sources} WHERE telegram_chat_id = $1 FOR UPDATE`, [event.sourceTelegramChatId]);
      if (source.rowCount !== 1 || !source.rows[0].enabled) { await client.query('ROLLBACK'); return undefined; }
      const existing = await client.query<DbMessage>(`SELECT id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at FROM ${this.tables.messages} WHERE source_id = $1 AND telegram_message_id = $2 FOR UPDATE`, [source.rows[0].id, event.telegramMessageId]);
      const content = event.text ?? event.caption;
      if (event.kind === 'new' && existing.rowCount === 1) {
        const latestRevision = await client.query<{ message_id: string; revision_number: number; content_snapshot: string | null; edited_at: Date | null; created_at: Date }>(`SELECT message_id, revision_number, content_snapshot, edited_at, created_at FROM ${this.tables.revisions} WHERE message_id = $1 ORDER BY revision_number DESC LIMIT 1`, [existing.rows[0].id]);
        await client.query('COMMIT');
        const revision = latestRevision.rows[0];
        return { message: messageFromRow(existing.rows[0]), revision: { messageId: revision.message_id, revisionNumber: revision.revision_number, ...(revision.content_snapshot ? { content: revision.content_snapshot } : {}), ...(revision.edited_at ? { editedAt: iso(revision.edited_at) } : {}), createdAt: iso(revision.created_at) }, operation: 'duplicate' };
      }
      if (event.kind === 'edit' && existing.rowCount === 0) { await client.query('ROLLBACK'); return undefined; }
      if (event.kind === 'edit' && existing.rowCount === 1 && existing.rows[0].content === (content ?? null) && existing.rows[0].edited_at?.toISOString() === (event.editedAt ? new Date(event.editedAt).toISOString() : undefined)) {
        const latestRevision = await client.query<{ message_id: string; revision_number: number; content_snapshot: string | null; edited_at: Date | null; created_at: Date }>(`SELECT message_id, revision_number, content_snapshot, edited_at, created_at FROM ${this.tables.revisions} WHERE message_id = $1 ORDER BY revision_number DESC LIMIT 1`, [existing.rows[0].id]);
        await client.query('COMMIT');
        const revision = latestRevision.rows[0];
        return { message: messageFromRow(existing.rows[0]), revision: { messageId: revision.message_id, revisionNumber: revision.revision_number, ...(revision.content_snapshot ? { content: revision.content_snapshot } : {}), ...(revision.edited_at ? { editedAt: iso(revision.edited_at) } : {}), createdAt: iso(revision.created_at) }, operation: 'duplicate' };
      }
      const saved = existing.rowCount === 1
        ? await client.query<DbMessage>(`UPDATE ${this.tables.messages} SET content = $1, edited_at = $2, media_metadata = $3, raw_event_metadata = $4 WHERE id = $5 RETURNING id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at`, [content ?? null, event.editedAt ?? null, event.media ?? null, event.metadata ?? {}, existing.rows[0].id])
        : await client.query<DbMessage>(`INSERT INTO ${this.tables.messages} (id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at`, [randomUUID(), source.rows[0].id, event.telegramMessageId, event.replyToTelegramMessageId ?? null, content ?? null, event.messageAt, event.editedAt ?? null, event.media ?? null, event.metadata ?? {}]);
      const revisionNumber = existing.rowCount === 1 ? (await client.query<{ value: number }>(`SELECT COALESCE(MAX(revision_number), 0) + 1 AS value FROM ${this.tables.revisions} WHERE message_id = $1`, [saved.rows[0].id])).rows[0].value : 1;
      const revision = await client.query<{ message_id: string; revision_number: number; content_snapshot: string | null; edited_at: Date | null; created_at: Date }>(`INSERT INTO ${this.tables.revisions} (id, message_id, revision_number, content_snapshot, edited_at, event_metadata) VALUES ($1,$2,$3,$4,$5,$6) RETURNING message_id, revision_number, content_snapshot, edited_at, created_at`, [randomUUID(), saved.rows[0].id, revisionNumber, content ?? null, event.editedAt ?? null, event.metadata ?? {}]);
      await client.query('COMMIT');
      const savedRevision = revision.rows[0];
      return { message: messageFromRow(saved.rows[0]), revision: { messageId: savedRevision.message_id, revisionNumber: savedRevision.revision_number, ...(savedRevision.content_snapshot ? { content: savedRevision.content_snapshot } : {}), ...(savedRevision.edited_at ? { editedAt: iso(savedRevision.edited_at) } : {}), createdAt: iso(savedRevision.created_at) }, operation: existing.rowCount === 1 ? 'edited' : 'inserted' };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async listMessages(limit: number): Promise<StoredMessage[]> {
    const result = await this.pool.query<DbMessage>(`SELECT id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at FROM ${this.tables.messages} ORDER BY message_at DESC LIMIT $1`, [limit]);
    return result.rows.map(messageFromRow);
  }
  async health(): Promise<boolean> {
    try { await this.pool.query(`SELECT 1 FROM ${this.tables.sources} LIMIT 1`); return true; } catch { return false; }
  }
  async close(): Promise<void> { await this.pool.end(); }
}
