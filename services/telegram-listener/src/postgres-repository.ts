import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { DEFAULT_ENTRY_STYLE, type Direction, type EntryDecision } from '../../../packages/contracts/src/signal.js';
import type {
  EntrySpecification,
  EntryStyle,
  SignalActionType,
  SignalLifecycleStatus,
  SignalObservation,
  SignalRevisionRecord,
  StoredSignal,
} from '../../../packages/contracts/src/signal.js';
import type { TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { AuthSession, UserSummary, Workspace, WorkspaceRole } from '../../../packages/contracts/src/auth.js';
import type { DiscoveredChannel, TelegramConnectionStatus } from '../../../packages/contracts/src/telegram-discovery.js';
import type { IngestionChatStatus, IngestionGap } from '../../../packages/contracts/src/telegram-ingestion.js';
import { SignalContextResolver } from '../../signal-engine/src/context-resolver.js';
import {
  DEFAULT_WORKSPACE_ID,
  type IngestedMessage,
  type ObservatoryRepository,
  type StoredMessage,
  type StoredSource,
  type DeletionResult,
  type AccountUpdateState,
  type IngestGapReason,
  type IngestStatus,
  type IngestTarget,
  type RetentionResult,
  type StoredTelegramConnection,
  type UpsertConnectionInput,
} from './repository.js';

type DbSource = { id: string; workspace_id?: string; telegram_chat_id: string; display_title: string; enabled: boolean; entry_style?: string | null; created_at: Date; updated_at: Date };
type DbMessage = { id: string; source_id: string; telegram_message_id: string; reply_to_telegram_message_id: string | null; content: string | null; message_at: Date; edited_at: Date | null; media_metadata: StoredMessage['media'] | null; raw_event_metadata: StoredMessage['metadata']; received_at: Date; deleted_at_source?: Date | null; content_purged_at?: Date | null; source_telegram_chat_id?: string; source_title?: string };

type DbSignalRow = {
  id: string;
  source_id: string;
  root_message_id: string;
  root_telegram_message_id: string;
  instrument: string | null;
  direction: 'BUY' | 'SELL' | null;
  entry_specification: EntrySpecification;
  stop_loss: string | null;
  take_profit_levels: string[];
  lifecycle_status: SignalLifecycleStatus;
  version: number;
  last_action_type: SignalActionType;
  related_message_ids: string[];
  created_at: Date;
  updated_at: Date;
};

type DbRevisionRow = {
  id: string;
  signal_id: string;
  source_message_id: string;
  source_telegram_message_id: string;
  revision_number: number;
  action_type: SignalActionType;
  structured_interpretation: SignalObservation;
  uncertainty: { warnings: string[]; ambiguityReasons?: string[] };
  explanation: string;
  created_at: Date;
};

const iso = (value: Date): string => value.toISOString();
const sourceFromRow = (row: DbSource): StoredSource => ({
  id: row.id,
  workspaceId: row.workspace_id,
  telegramChatId: row.telegram_chat_id,
  displayTitle: row.display_title,
  enabled: row.enabled,
  entryStyle: row.entry_style === 'ALWAYS_MARKET' ? 'ALWAYS_MARKET' : DEFAULT_ENTRY_STYLE,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});
const messageFromRow = (row: DbMessage): StoredMessage => ({
  id: row.id,
  sourceId: row.source_id,
  telegramMessageId: row.telegram_message_id,
  ...(row.reply_to_telegram_message_id ? { replyToTelegramMessageId: row.reply_to_telegram_message_id } : {}),
  ...(row.content ? { content: row.content } : {}),
  messageAt: iso(row.message_at),
  ...(row.edited_at ? { editedAt: iso(row.edited_at) } : {}),
  ...(row.media_metadata ? { media: row.media_metadata } : {}),
  metadata: row.raw_event_metadata,
  receivedAt: iso(row.received_at),
  ...(row.deleted_at_source ? { deletedAtSource: iso(row.deleted_at_source) } : {}),
  ...(row.content_purged_at ? { contentPurgedAt: iso(row.content_purged_at) } : {}),
  ...(row.source_telegram_chat_id ? { sourceTelegramChatId: row.source_telegram_chat_id } : {}),
  ...(row.source_title ? { sourceTitle: row.source_title } : {}),
});

const signalFromRow = (row: DbSignalRow, revisions?: SignalRevisionRecord[]): StoredSignal => ({
  id: row.id,
  sourceId: row.source_id,
  rootMessageId: row.root_message_id,
  rootTelegramMessageId: row.root_telegram_message_id,
  ...(row.instrument ? { instrument: row.instrument } : {}),
  ...(row.direction ? { direction: row.direction } : {}),
  entrySpecification: row.entry_specification,
  ...(row.stop_loss ? { stopLoss: row.stop_loss } : {}),
  takeProfitLevels: Array.isArray(row.take_profit_levels) ? row.take_profit_levels : [],
  lifecycleStatus: row.lifecycle_status,
  version: row.version,
  lastActionType: row.last_action_type ?? 'ENTRY',
  relatedMessageIds: Array.isArray(row.related_message_ids) ? row.related_message_ids : [],
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  ...(revisions ? { revisions } : {}),
});

/** PostgreSQL persistence adapter. It never contacts Telegram or a broker. */
export class PostgresObservatoryRepository implements ObservatoryRepository {
  private readonly pool: Pool;
  private readonly tables: Record<'sources' | 'messages' | 'revisions' | 'signals' | 'signalRevisions' | 'workspaces' | 'users' | 'members' | 'sessions' | 'connections' | 'discoveredChannels' | 'ingestState' | 'ingestGaps', string>;
  private readonly resolver = new SignalContextResolver();

  constructor(databaseUrl: string, schema = 'public') {
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Invalid PostgreSQL schema name.');
    const prefix = `"${schema}"`;
    this.tables = {
      sources: `${prefix}."telegram_sources"`,
      messages: `${prefix}."telegram_messages"`,
      revisions: `${prefix}."message_revisions"`,
      signals: `${prefix}."signals"`,
      signalRevisions: `${prefix}."signal_revisions"`,
      workspaces: `${prefix}."workspaces"`,
      users: `${prefix}."users"`,
      members: `${prefix}."workspace_members"`,
      sessions: `${prefix}."user_sessions"`,
      connections: `${prefix}."telegram_connections"`,
      discoveredChannels: `${prefix}."telegram_discovered_channels"`,
      ingestState: `${prefix}."telegram_ingest_state"`,
      ingestGaps: `${prefix}."telegram_ingest_gaps"`,
    };
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async upsertSource(source: { telegramChatId: string; displayTitle: string; enabled: boolean }, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource> {
    const result = await this.pool.query<DbSource>(
      `INSERT INTO ${this.tables.sources} (id, workspace_id, telegram_chat_id, display_title, enabled)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, telegram_chat_id) DO UPDATE SET display_title = EXCLUDED.display_title, enabled = EXCLUDED.enabled, updated_at = now()
       RETURNING id, workspace_id, telegram_chat_id, display_title, enabled, configuration->>'entryStyle' AS entry_style, created_at, updated_at`,
      [randomUUID(), workspaceId, source.telegramChatId, source.displayTitle, source.enabled]
    );
    return sourceFromRow(result.rows[0]);
  }

  async getSource(telegramChatId: string, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource | undefined> {
    const res = await this.pool.query<DbSource>(
      `SELECT id, workspace_id, telegram_chat_id, display_title, enabled, configuration->>'entryStyle' AS entry_style, created_at, updated_at
       FROM ${this.tables.sources}
       WHERE workspace_id = $1 AND telegram_chat_id = $2`,
      [workspaceId, telegramChatId]
    );
    return res.rows[0] ? sourceFromRow(res.rows[0]) : undefined;
  }

  async setSourceEntryStyle(workspaceId: string, telegramChatId: string, entryStyle: EntryStyle): Promise<StoredSource | undefined> {
    const res = await this.pool.query<DbSource>(
      `UPDATE ${this.tables.sources}
       SET configuration = jsonb_set(COALESCE(configuration, '{}'::jsonb), '{entryStyle}', to_jsonb($3::text)), updated_at = now()
       WHERE workspace_id = $1 AND telegram_chat_id = $2
       RETURNING id, workspace_id, telegram_chat_id, display_title, enabled, configuration->>'entryStyle' AS entry_style, created_at, updated_at`,
      [workspaceId, telegramChatId, entryStyle]
    );
    return res.rows[0] ? sourceFromRow(res.rows[0]) : undefined;
  }

  async listSources(limit = 100, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource[]> {
    const res = await this.pool.query<DbSource>(
      `SELECT id, workspace_id, telegram_chat_id, display_title, enabled, configuration->>'entryStyle' AS entry_style, created_at, updated_at
       FROM ${this.tables.sources}
       WHERE workspace_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [workspaceId, limit]
    );
    return res.rows.map(sourceFromRow);
  }

  async saveEntryDecision(workspaceId: string, signalId: string, expected: { direction: Direction; price: string }, decision: EntryDecision): Promise<boolean> {
    // updated_at is left alone: this completes the signal, it is not new activity on it.
    const result = await this.pool.query(
      `UPDATE ${this.tables.signals} s
       SET entry_specification = jsonb_set(s.entry_specification, '{decision}', $5::jsonb)
       FROM ${this.tables.sources} src
       WHERE s.id = $2 AND src.id = s.source_id AND src.workspace_id = $1
         AND s.lifecycle_status <> 'SOURCE_DELETED'
         AND s.direction::text = $3
         AND s.entry_specification->>'type' = 'AT_PRICE'
         AND s.entry_specification->>'price' = $4
         AND s.entry_specification->'decision' IS NULL`,
      [workspaceId, signalId, expected.direction, expected.price, JSON.stringify(decision)]
    );
    return result.rowCount === 1;
  }

  async ingest(event: TelegramMessageEvent, workspaceId = DEFAULT_WORKSPACE_ID): Promise<IngestedMessage | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Workspace-scoped (audit D1): several workspaces may allowlist the same chat
      // (UNIQUE (workspace_id, telegram_chat_id)); an unscoped lookup returned >1 row and
      // silently dropped the message for every workspace.
      const source = await client.query<Pick<DbSource, 'id' | 'enabled'>>(`SELECT id, enabled FROM ${this.tables.sources} WHERE workspace_id = $1 AND telegram_chat_id = $2 FOR UPDATE`, [workspaceId, event.sourceTelegramChatId]);
      if (source.rowCount !== 1 || !source.rows[0].enabled) { await client.query('ROLLBACK'); return undefined; }
      const existing = await client.query<DbMessage>(`SELECT id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at FROM ${this.tables.messages} WHERE source_id = $1 AND telegram_message_id = $2 FOR UPDATE`, [source.rows[0].id, event.telegramMessageId]);
      const content = event.text ?? event.caption;

      if (event.kind === 'new' && existing.rowCount === 1) {
        const rev = await client.query<{ revision_number: number }>(`SELECT revision_number FROM ${this.tables.revisions} WHERE message_id = $1 ORDER BY revision_number DESC LIMIT 1`, [existing.rows[0].id]);
        await client.query('COMMIT');
        return { message: messageFromRow(existing.rows[0]), revision: { messageId: existing.rows[0].id, revisionNumber: rev.rows[0].revision_number, createdAt: iso(existing.rows[0].received_at) }, operation: 'duplicate' };
      }
      if (event.kind === 'edit' && existing.rowCount !== 1) { await client.query('ROLLBACK'); return undefined; }

      if (event.kind === 'edit' && existing.rowCount === 1) {
        const sameContent = existing.rows[0].content === content;
        const sameEditedAt = (existing.rows[0].edited_at?.toISOString() ?? undefined) === event.editedAt;
        if (sameContent && sameEditedAt) {
          const rev = await client.query<{ revision_number: number }>(`SELECT revision_number FROM ${this.tables.revisions} WHERE message_id = $1 ORDER BY revision_number DESC LIMIT 1`, [existing.rows[0].id]);
          await client.query('COMMIT');
          return { message: messageFromRow(existing.rows[0]), revision: { messageId: existing.rows[0].id, revisionNumber: rev.rows[0].revision_number, createdAt: iso(existing.rows[0].received_at) }, operation: 'duplicate' };
        }
        if (existing.rows[0].edited_at && event.editedAt && new Date(event.editedAt) <= existing.rows[0].edited_at) {
          const rev = await client.query<{ revision_number: number }>(`SELECT revision_number FROM ${this.tables.revisions} WHERE message_id = $1 ORDER BY revision_number DESC LIMIT 1`, [existing.rows[0].id]);
          await client.query('COMMIT');
          return { message: messageFromRow(existing.rows[0]), revision: { messageId: existing.rows[0].id, revisionNumber: rev.rows[0].revision_number, createdAt: iso(existing.rows[0].received_at) }, operation: 'duplicate' };
        }
      }

      let messageId: string;
      let returnedMessage: StoredMessage;
      let revisionNumber: number;

      if (existing.rowCount === 1) {
        messageId = existing.rows[0].id;
        const updated = await client.query<DbMessage>(`UPDATE ${this.tables.messages} SET content = COALESCE($1, content), edited_at = COALESCE($2, edited_at), media_metadata = COALESCE($3, media_metadata), raw_event_metadata = COALESCE($4, raw_event_metadata) WHERE id = $5 RETURNING id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at`, [content, event.editedAt, event.media ? JSON.stringify(event.media) : null, event.metadata ? JSON.stringify(event.metadata) : null, messageId]);
        const revCount = await client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${this.tables.revisions} WHERE message_id = $1`, [messageId]);
        revisionNumber = Number(revCount.rows[0].count) + 1;
        returnedMessage = messageFromRow(updated.rows[0]);
      } else {
        messageId = randomUUID();
        revisionNumber = 1;
        const inserted = await client.query<DbMessage>(`INSERT INTO ${this.tables.messages} (id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at`, [messageId, source.rows[0].id, event.telegramMessageId, event.replyToTelegramMessageId ?? null, content, event.messageAt, event.editedAt ?? null, event.media ? JSON.stringify(event.media) : null, JSON.stringify(event.metadata ?? {})]);
        returnedMessage = messageFromRow(inserted.rows[0]);
      }

      const revId = randomUUID();
      await client.query(`INSERT INTO ${this.tables.revisions} (id, message_id, revision_number, content_snapshot, edited_at, event_metadata) VALUES ($1, $2, $3, $4, $5, $6)`, [revId, messageId, revisionNumber, content, event.editedAt ?? null, JSON.stringify(event.metadata ?? {})]);

      // Signal Context Resolution
      const activeSignalRows = await client.query<DbSignalRow>(
        `SELECT s.id, s.source_id, s.root_message_id, m.telegram_message_id AS root_telegram_message_id,
                s.instrument, s.direction, s.entry_specification, s.stop_loss, s.take_profit_levels,
                s.lifecycle_status, s.version, s.last_action_type, s.related_message_ids, s.created_at, s.updated_at
         FROM ${this.tables.signals} s
         JOIN ${this.tables.messages} m ON m.id = s.root_message_id
         WHERE s.source_id = $1
         FOR UPDATE OF s`,
        [source.rows[0].id]
      );

      const activeSignals: StoredSignal[] = activeSignalRows.rows.map((row) => signalFromRow(row));

      const resolution = this.resolver.resolveMessage(
        {
          sourceId: source.rows[0].id,
          telegramMessageId: event.telegramMessageId,
          replyToTelegramMessageId: event.replyToTelegramMessageId,
          content,
          messageAt: event.messageAt,
          editedAt: event.editedAt,
        },
        activeSignals
      );

      let storedSignalResult: StoredSignal | undefined;
      let storedRevisionResult: SignalRevisionRecord | undefined;

      if (resolution.signal && resolution.revision) {
        const sig = resolution.signal;
        const rev = resolution.revision;

        const rootMessageUuid = (sig.rootMessageId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sig.rootMessageId))
          ? sig.rootMessageId
          : messageId;
        sig.rootMessageId = rootMessageUuid;

        await client.query(
          `INSERT INTO ${this.tables.signals}
             (id, source_id, root_message_id, instrument, direction, entry_specification, stop_loss, take_profit_levels, lifecycle_status, version, last_action_type, related_message_ids, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
           ON CONFLICT (id) DO UPDATE SET
             instrument = EXCLUDED.instrument,
             direction = EXCLUDED.direction,
             entry_specification = EXCLUDED.entry_specification,
             stop_loss = EXCLUDED.stop_loss,
             take_profit_levels = EXCLUDED.take_profit_levels,
             lifecycle_status = EXCLUDED.lifecycle_status,
             version = EXCLUDED.version,
             last_action_type = EXCLUDED.last_action_type,
             related_message_ids = EXCLUDED.related_message_ids,
             updated_at = now()`,
          [
            sig.id,
            sig.sourceId,
            rootMessageUuid,
            sig.instrument ?? null,
            sig.direction ?? null,
            JSON.stringify(sig.entrySpecification),
            sig.stopLoss ? sig.stopLoss : null,
            JSON.stringify(sig.takeProfitLevels),
            sig.lifecycleStatus,
            sig.version,
            sig.lastActionType,
            JSON.stringify(sig.relatedMessageIds),
          ]
        );

        await client.query(
          `INSERT INTO ${this.tables.signalRevisions}
             (id, signal_id, source_message_id, revision_number, action_type, structured_interpretation, uncertainty, explanation, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            rev.id,
            rev.signalId,
            messageId,
            rev.revisionNumber,
            rev.actionType,
            JSON.stringify(rev.structuredInterpretation),
            JSON.stringify(rev.uncertainty),
            rev.explanation,
            rev.createdAt,
          ]
        );

        storedSignalResult = sig;
        storedRevisionResult = rev;
      }

      await client.query('COMMIT');
      return {
        message: returnedMessage,
        revision: { messageId, revisionNumber, ...(content ? { content } : {}), ...(event.editedAt ? { editedAt: event.editedAt } : {}), createdAt: iso(returnedMessage.receivedAt ? new Date(returnedMessage.receivedAt) : new Date()) },
        operation: existing.rowCount === 1 ? 'edited' : 'inserted',
        signal: storedSignalResult,
        signalRevision: storedRevisionResult,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listMessages(limit: number, workspaceId?: string): Promise<StoredMessage[]> {
    if (workspaceId) {
      const result = await this.pool.query<DbMessage>(
        `SELECT m.id, m.source_id, m.telegram_message_id, m.reply_to_telegram_message_id, m.content, m.message_at, m.edited_at, m.media_metadata, m.raw_event_metadata, m.received_at,
                m.deleted_at_source, m.content_purged_at, s.telegram_chat_id AS source_telegram_chat_id, s.display_title AS source_title
         FROM ${this.tables.messages} m
         JOIN ${this.tables.sources} s ON s.id = m.source_id
         WHERE s.workspace_id = $2
         ORDER BY m.message_at DESC
         LIMIT $1`,
        [limit, workspaceId]
      );
      return result.rows.map(messageFromRow);
    }
    const result = await this.pool.query<DbMessage>(`SELECT id, source_id, telegram_message_id, reply_to_telegram_message_id, content, message_at, edited_at, media_metadata, raw_event_metadata, received_at FROM ${this.tables.messages} ORDER BY message_at DESC LIMIT $1`, [limit]);
    return result.rows.map(messageFromRow);
  }

  async listSignals(limit = 50, workspaceId?: string): Promise<StoredSignal[]> {
    const query = workspaceId
      ? `SELECT s.id, s.source_id, s.root_message_id, m.telegram_message_id AS root_telegram_message_id,
                s.instrument, s.direction, s.entry_specification, s.stop_loss, s.take_profit_levels,
                s.lifecycle_status, s.version, s.last_action_type, s.related_message_ids, s.created_at, s.updated_at
         FROM ${this.tables.signals} s
         JOIN ${this.tables.messages} m ON m.id = s.root_message_id
         JOIN ${this.tables.sources} src ON src.id = s.source_id
         WHERE src.workspace_id = $2
         ORDER BY s.updated_at DESC
         LIMIT $1`
      : `SELECT s.id, s.source_id, s.root_message_id, m.telegram_message_id AS root_telegram_message_id,
                s.instrument, s.direction, s.entry_specification, s.stop_loss, s.take_profit_levels,
                s.lifecycle_status, s.version, s.last_action_type, s.related_message_ids, s.created_at, s.updated_at
         FROM ${this.tables.signals} s
         JOIN ${this.tables.messages} m ON m.id = s.root_message_id
         ORDER BY s.updated_at DESC
         LIMIT $1`;
    const params = workspaceId ? [limit, workspaceId] : [limit];
    const signalRows = await this.pool.query<DbSignalRow>(query, params);

    const signals: StoredSignal[] = [];
    for (const row of signalRows.rows) {
      const revisions = await this.fetchSignalRevisions(row.id);
      signals.push(signalFromRow(row, revisions));
    }
    return signals;
  }

  async getSignal(id: string, workspaceId?: string): Promise<StoredSignal | undefined> {
    const query = workspaceId
      ? `SELECT s.id, s.source_id, s.root_message_id, m.telegram_message_id AS root_telegram_message_id,
                s.instrument, s.direction, s.entry_specification, s.stop_loss, s.take_profit_levels,
                s.lifecycle_status, s.version, s.last_action_type, s.related_message_ids, s.created_at, s.updated_at
         FROM ${this.tables.signals} s
         JOIN ${this.tables.messages} m ON m.id = s.root_message_id
         JOIN ${this.tables.sources} src ON src.id = s.source_id
         WHERE s.id = $1 AND src.workspace_id = $2`
      : `SELECT s.id, s.source_id, s.root_message_id, m.telegram_message_id AS root_telegram_message_id,
                s.instrument, s.direction, s.entry_specification, s.stop_loss, s.take_profit_levels,
                s.lifecycle_status, s.version, s.last_action_type, s.related_message_ids, s.created_at, s.updated_at
         FROM ${this.tables.signals} s
         JOIN ${this.tables.messages} m ON m.id = s.root_message_id
         WHERE s.id = $1`;
    const params = workspaceId ? [id, workspaceId] : [id];
    const signalRows = await this.pool.query<DbSignalRow>(query, params);
    if (signalRows.rowCount !== 1) return undefined;
    const revisions = await this.fetchSignalRevisions(id);
    return signalFromRow(signalRows.rows[0], revisions);
  }

  private async fetchSignalRevisions(signalId: string): Promise<SignalRevisionRecord[]> {
    const revRows = await this.pool.query<DbRevisionRow>(
      `SELECT r.id, r.signal_id, r.source_message_id, m.telegram_message_id AS source_telegram_message_id,
              r.revision_number, r.action_type, r.structured_interpretation, r.uncertainty, r.explanation, r.created_at
       FROM ${this.tables.signalRevisions} r
       JOIN ${this.tables.messages} m ON m.id = r.source_message_id
       WHERE r.signal_id = $1
       ORDER BY r.revision_number ASC`,
      [signalId]
    );
    return revRows.rows.map((row) => ({
      id: row.id,
      signalId: row.signal_id,
      sourceMessageId: row.source_message_id,
      telegramMessageId: row.source_telegram_message_id,
      revisionNumber: row.revision_number,
      actionType: row.action_type,
      structuredInterpretation: row.structured_interpretation,
      uncertainty: row.uncertainty,
      explanation: row.explanation,
      createdAt: iso(row.created_at),
    }));
  }

  // Tenancy & RBAC implementations
  async getWorkspace(id: string): Promise<Workspace | undefined> {
    const res = await this.pool.query<{ id: string; slug: string; name: string; created_at: Date; updated_at: Date }>(
      `SELECT id, slug, name, created_at, updated_at FROM ${this.tables.workspaces} WHERE id = $1`,
      [id]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return { id: r.id, slug: r.slug, name: r.name, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
  }

  async getWorkspaceBySlug(slug: string): Promise<Workspace | undefined> {
    const res = await this.pool.query<{ id: string; slug: string; name: string; created_at: Date; updated_at: Date }>(
      `SELECT id, slug, name, created_at, updated_at FROM ${this.tables.workspaces} WHERE slug = $1`,
      [slug]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return { id: r.id, slug: r.slug, name: r.name, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
  }

  async listWorkspacesForUser(userId: string): Promise<Array<{ workspace: Workspace; role: WorkspaceRole }>> {
    const res = await this.pool.query<{ id: string; slug: string; name: string; created_at: Date; updated_at: Date; role: WorkspaceRole }>(
      `SELECT w.id, w.slug, w.name, w.created_at, w.updated_at, m.role
       FROM ${this.tables.members} m
       JOIN ${this.tables.workspaces} w ON w.id = m.workspace_id
       WHERE m.user_id = $1`,
      [userId]
    );
    return res.rows.map((r) => ({
      workspace: { id: r.id, slug: r.slug, name: r.name, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) },
      role: r.role,
    }));
  }

  async getUserByEmail(email: string): Promise<(UserSummary & { passwordHash: string }) | undefined> {
    const res = await this.pool.query<{ id: string; email: string; password_hash: string; full_name: string; is_active: boolean; created_at: Date }>(
      `SELECT id, email, password_hash, full_name, is_active, created_at FROM ${this.tables.users} WHERE LOWER(email) = LOWER($1)`,
      [email.trim()]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return { id: r.id, email: r.email, fullName: r.full_name, isActive: r.is_active, passwordHash: r.password_hash, createdAt: iso(r.created_at) };
  }

  async getWorkspaceRole(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined> {
    const res = await this.pool.query<{ role: WorkspaceRole }>(
      `SELECT m.role FROM ${this.tables.members} m
       JOIN ${this.tables.users} u ON u.id = m.user_id
       WHERE m.workspace_id = $1 AND m.user_id = $2 AND u.is_active = true`,
      [workspaceId, userId]
    );
    return res.rows[0]?.role;
  }

  async getUserById(id: string): Promise<UserSummary | undefined> {
    const res = await this.pool.query<{ id: string; email: string; full_name: string; is_active: boolean; created_at: Date }>(
      `SELECT id, email, full_name, is_active, created_at FROM ${this.tables.users} WHERE id = $1`,
      [id]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return { id: r.id, email: r.email, fullName: r.full_name, isActive: r.is_active, createdAt: iso(r.created_at) };
  }

  async createSession(session: AuthSession): Promise<AuthSession> {
    await this.pool.query(
      `INSERT INTO ${this.tables.sessions} (id, user_id, workspace_id, token_hash, role, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [session.id, session.userId, session.workspaceId, session.id, session.role, session.expiresAt, session.revokedAt ?? null, session.createdAt]
    );
    return session;
  }

  async getSession(sessionId: string): Promise<AuthSession | undefined> {
    const res = await this.pool.query<{ id: string; user_id: string; workspace_id: string; role: WorkspaceRole; expires_at: Date; revoked_at: Date | null; created_at: Date }>(
      `SELECT id, user_id, workspace_id, role, expires_at, revoked_at, created_at FROM ${this.tables.sessions} WHERE id = $1`,
      [sessionId]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      workspaceId: r.workspace_id,
      role: r.role,
      expiresAt: iso(r.expires_at),
      revokedAt: r.revoked_at ? iso(r.revoked_at) : undefined,
      createdAt: iso(r.created_at),
    };
  }

  async revokeSession(sessionId: string): Promise<boolean> {
    const res = await this.pool.query(`UPDATE ${this.tables.sessions} SET revoked_at = now() WHERE id = $1`, [sessionId]);
    return (res.rowCount ?? 0) > 0;
  }

  async getUserWithPasswordById(id: string): Promise<(UserSummary & { passwordHash: string }) | undefined> {
    const res = await this.pool.query<{ id: string; email: string; password_hash: string; full_name: string; is_active: boolean; created_at: Date }>(
      `SELECT id, email, password_hash, full_name, is_active, created_at FROM ${this.tables.users} WHERE id = $1`,
      [id]
    );
    if (res.rowCount !== 1) return undefined;
    const r = res.rows[0];
    return { id: r.id, email: r.email, fullName: r.full_name, isActive: r.is_active, passwordHash: r.password_hash, createdAt: iso(r.created_at) };
  }

  async updateUserPassword(userId: string, newPasswordHash: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.tables.users} SET password_hash = $2, updated_at = now() WHERE id = $1`,
      [userId, newPasswordHash]
    );
  }

  async revokeAllUserSessions(userId: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE ${this.tables.sessions} SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    return res.rowCount ?? 0;
  }

  async getConnection(workspaceId: string): Promise<StoredTelegramConnection | undefined> {
    const res = await this.pool.query<{
      id: string;
      workspace_id: string;
      telegram_user_id: string | null;
      phone_number: string;
      first_name: string | null;
      username: string | null;
      session_encrypted: string | null;
      status: TelegramConnectionStatus;
      error_message: string | null;
      flow_state_encrypted: string | null;
      flow_expires_at: Date | null;
      attempt_count: number | null;
      ingest_status: IngestStatus | null;
      ingest_heartbeat_at: Date | null;
      ingest_error_code: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, workspace_id, telegram_user_id, phone_number, first_name, username, session_encrypted, status, error_message, flow_state_encrypted, flow_expires_at, attempt_count,
              ingest_status, ingest_heartbeat_at, ingest_error_code, created_at, updated_at
       FROM ${this.tables.connections}
       WHERE workspace_id = $1`,
      [workspaceId]
    );
    if (!res.rows[0]) return undefined;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      telegramUserId: r.telegram_user_id ?? undefined,
      phoneNumber: r.phone_number,
      firstName: r.first_name ?? undefined,
      username: r.username ?? undefined,
      sessionEncrypted: r.session_encrypted ?? undefined,
      status: r.status,
      errorMessage: r.error_message ?? undefined,
      flowStateEncrypted: r.flow_state_encrypted ?? undefined,
      flowExpiresAt: r.flow_expires_at ? iso(r.flow_expires_at) : undefined,
      attemptCount: r.attempt_count ?? 0,
      ...(r.ingest_status ? { ingestStatus: r.ingest_status } : {}),
      ...(r.ingest_heartbeat_at ? { ingestHeartbeatAt: iso(r.ingest_heartbeat_at) } : {}),
      ...(r.ingest_error_code ? { ingestErrorCode: r.ingest_error_code } : {}),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  async upsertConnection(conn: UpsertConnectionInput): Promise<StoredTelegramConnection> {
    const res = await this.pool.query<{
      id: string;
      workspace_id: string;
      telegram_user_id: string | null;
      phone_number: string;
      first_name: string | null;
      username: string | null;
      session_encrypted: string | null;
      status: TelegramConnectionStatus;
      error_message: string | null;
      flow_state_encrypted: string | null;
      flow_expires_at: Date | null;
      attempt_count: number | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO ${this.tables.connections} (
         id, workspace_id, telegram_user_id, phone_number, first_name, username,
         session_encrypted, status, error_message, flow_state_encrypted, flow_expires_at, attempt_count, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (workspace_id) DO UPDATE SET
         telegram_user_id = EXCLUDED.telegram_user_id,
         phone_number = EXCLUDED.phone_number,
         first_name = EXCLUDED.first_name,
         username = EXCLUDED.username,
         session_encrypted = EXCLUDED.session_encrypted,
         status = EXCLUDED.status,
         error_message = EXCLUDED.error_message,
         flow_state_encrypted = EXCLUDED.flow_state_encrypted,
         flow_expires_at = EXCLUDED.flow_expires_at,
         attempt_count = EXCLUDED.attempt_count,
         updated_at = now()
       RETURNING id, workspace_id, telegram_user_id, phone_number, first_name, username, session_encrypted, status, error_message, flow_state_encrypted, flow_expires_at, attempt_count, created_at, updated_at`,
      [
        randomUUID(),
        conn.workspaceId,
        conn.telegramUserId ? BigInt(conn.telegramUserId) : null,
        conn.phoneNumber,
        conn.firstName ?? null,
        conn.username ?? null,
        conn.sessionEncrypted ?? null,
        conn.status,
        conn.errorMessage ?? null,
        conn.flowStateEncrypted ?? null,
        conn.flowExpiresAt ? new Date(conn.flowExpiresAt) : null,
        conn.attemptCount ?? 0,
      ]
    );
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      telegramUserId: r.telegram_user_id ?? undefined,
      phoneNumber: r.phone_number,
      firstName: r.first_name ?? undefined,
      username: r.username ?? undefined,
      sessionEncrypted: r.session_encrypted ?? undefined,
      status: r.status,
      errorMessage: r.error_message ?? undefined,
      flowStateEncrypted: r.flow_state_encrypted ?? undefined,
      flowExpiresAt: r.flow_expires_at ? iso(r.flow_expires_at) : undefined,
      attemptCount: r.attempt_count ?? 0,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  async incrementConnectionAttempts(workspaceId: string, maxAttempts = 5): Promise<{ attemptCount: number; invalidated: boolean }> {
    const res = await this.pool.query<{
      attempt_count: number;
      status: TelegramConnectionStatus;
    }>(
      `UPDATE ${this.tables.connections}
       SET
         attempt_count = attempt_count + 1,
         status = CASE WHEN attempt_count + 1 >= $2 THEN 'ERROR' ELSE status END,
         flow_state_encrypted = CASE WHEN attempt_count + 1 >= $2 THEN NULL ELSE flow_state_encrypted END,
         error_message = CASE WHEN attempt_count + 1 >= $2 THEN 'Too many failed verification attempts. Flow invalidated.' ELSE error_message END,
         updated_at = now()
       WHERE workspace_id = $1 AND status IN ('PENDING_AUTH', 'REQUIRES_2FA')
       RETURNING attempt_count, status`,
      [workspaceId, maxAttempts]
    );

    if (!res.rows[0]) {
      const current = await this.getConnection(workspaceId);
      const count = current?.attemptCount ?? maxAttempts;
      return { attemptCount: count, invalidated: true };
    }

    const row = res.rows[0];
    return {
      attemptCount: row.attempt_count,
      invalidated: row.status === 'ERROR' || row.attempt_count >= maxAttempts,
    };
  }

  async deleteConnection(workspaceId: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.tables.connections} WHERE workspace_id = $1`, [workspaceId]);
  }

  async disconnectTelegram(workspaceId: string): Promise<{ channelsRemoved: number; sourcesDisabled: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Disable only sources that came from this account's discovered directory; sources are
      // kept (not deleted) because telegram_messages and signals reference them.
      const disabled = await client.query(
        `UPDATE ${this.tables.sources} s
         SET enabled = false, updated_at = now()
         FROM ${this.tables.discoveredChannels} c
         WHERE s.workspace_id = $1 AND c.workspace_id = $1
           AND s.telegram_chat_id = c.telegram_chat_id AND s.enabled = true`,
        [workspaceId]
      );
      const removed = await client.query(`DELETE FROM ${this.tables.discoveredChannels} WHERE workspace_id = $1`, [workspaceId]);
      // Ingestion checkpoints live until disconnect (retention policy §2). Gap events keep their 90-day schedule.
      await client.query(
        `DELETE FROM ${this.tables.ingestState} WHERE source_id IN (SELECT id FROM ${this.tables.sources} WHERE workspace_id = $1)`,
        [workspaceId]
      );
      await client.query(`DELETE FROM ${this.tables.connections} WHERE workspace_id = $1`, [workspaceId]);
      await client.query('COMMIT');
      return { channelsRemoved: removed.rowCount ?? 0, sourcesDisabled: disabled.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listDiscoveredChannels(workspaceId: string): Promise<DiscoveredChannel[]> {
    const res = await this.pool.query<{
      id: string;
      workspace_id: string;
      telegram_chat_id: string;
      title: string;
      chat_type: 'channel' | 'supergroup' | 'group';
      username: string | null;
      is_creator: boolean;
      is_admin: boolean;
      can_send_messages: boolean;
      participants_count: number | null;
      discovered_at: Date;
      is_selected: boolean;
    }>(
      `SELECT c.id, c.workspace_id, c.telegram_chat_id::text, c.title, c.chat_type, c.username,
              c.is_creator, c.is_admin, c.can_send_messages, c.participants_count, c.discovered_at,
              (s.id IS NOT NULL AND s.enabled = true) AS is_selected
       FROM ${this.tables.discoveredChannels} c
       LEFT JOIN ${this.tables.sources} s
         ON s.workspace_id = c.workspace_id AND s.telegram_chat_id = c.telegram_chat_id
       WHERE c.workspace_id = $1
       ORDER BY c.title ASC`,
      [workspaceId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      telegramChatId: r.telegram_chat_id,
      title: r.title,
      chatType: r.chat_type,
      username: r.username ?? undefined,
      isCreator: r.is_creator,
      isAdmin: r.is_admin,
      canSendMessages: r.can_send_messages,
      participantsCount: r.participants_count ?? undefined,
      isSelected: r.is_selected,
      discoveredAt: iso(r.discovered_at),
    }));
  }

  async saveDiscoveredChannels(
    workspaceId: string,
    channels: Array<Omit<DiscoveredChannel, 'id' | 'workspaceId' | 'isSelected' | 'discoveredAt'>>
  ): Promise<DiscoveredChannel[]> {
    for (const c of channels) {
      await this.pool.query(
        `INSERT INTO ${this.tables.discoveredChannels} (
           id, workspace_id, telegram_chat_id, title, chat_type, username,
           is_creator, is_admin, can_send_messages, participants_count, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         ON CONFLICT (workspace_id, telegram_chat_id) DO UPDATE SET
           title = EXCLUDED.title,
           chat_type = EXCLUDED.chat_type,
           username = EXCLUDED.username,
           is_creator = EXCLUDED.is_creator,
           is_admin = EXCLUDED.is_admin,
           can_send_messages = EXCLUDED.can_send_messages,
           participants_count = EXCLUDED.participants_count,
           updated_at = now()`,
        [
          randomUUID(),
          workspaceId,
          BigInt(c.telegramChatId),
          c.title,
          c.chatType,
          c.username ?? null,
          c.isCreator,
          c.isAdmin,
          c.canSendMessages,
          c.participantsCount ?? null,
        ]
      );
    }
    return this.listDiscoveredChannels(workspaceId);
  }

  async selectChannel(workspaceId: string, telegramChatId: string, selected: boolean): Promise<DiscoveredChannel> {
    const channelRows = await this.pool.query<{
      id: string;
      workspace_id: string;
      telegram_chat_id: string;
      title: string;
      chat_type: 'channel' | 'supergroup' | 'group';
      username: string | null;
      is_creator: boolean;
      is_admin: boolean;
      can_send_messages: boolean;
      participants_count: number | null;
      discovered_at: Date;
    }>(
      `SELECT id, workspace_id, telegram_chat_id::text, title, chat_type, username,
              is_creator, is_admin, can_send_messages, participants_count, discovered_at
       FROM ${this.tables.discoveredChannels}
       WHERE workspace_id = $1 AND telegram_chat_id = $2`,
      [workspaceId, BigInt(telegramChatId)]
    );

    if (channelRows.rowCount !== 1) {
      throw new Error(`Channel with telegramChatId ${telegramChatId} not found in discovered directory.`);
    }

    const c = channelRows.rows[0];

    if (selected) {
      await this.upsertSource(
        {
          telegramChatId: c.telegram_chat_id,
          displayTitle: c.title,
          enabled: true,
        },
        workspaceId
      );
    } else {
      await this.pool.query(
        `UPDATE ${this.tables.sources}
         SET enabled = false, updated_at = now()
         WHERE workspace_id = $1 AND telegram_chat_id = $2`,
        [workspaceId, BigInt(c.telegram_chat_id)]
      );
    }

    return {
      id: c.id,
      workspaceId: c.workspace_id,
      telegramChatId: c.telegram_chat_id,
      title: c.title,
      chatType: c.chat_type,
      username: c.username ?? undefined,
      isCreator: c.is_creator,
      isAdmin: c.is_admin,
      canSendMessages: c.can_send_messages,
      participantsCount: c.participants_count ?? undefined,
      isSelected: selected,
      discoveredAt: iso(c.discovered_at),
    };
  }

  async listIngestTargets(): Promise<IngestTarget[]> {
    const res = await this.pool.query<{
      workspace_id: string; session_encrypted: string; ingest_heartbeat_at: Date | null;
      update_pts: number | null; update_qts: number | null; update_date: Date | null; update_seq: number | null;
    }>(
      `SELECT workspace_id, session_encrypted, ingest_heartbeat_at, update_pts, update_qts, update_date, update_seq
       FROM ${this.tables.connections}
       WHERE status = 'CONNECTED' AND session_encrypted IS NOT NULL`
    );
    return res.rows.map((r) => ({
      workspaceId: r.workspace_id,
      sessionEncrypted: r.session_encrypted,
      ...(r.ingest_heartbeat_at ? { ingestHeartbeatAt: iso(r.ingest_heartbeat_at) } : {}),
      ...(r.update_pts !== null && r.update_date !== null
        ? { updateState: { pts: r.update_pts, qts: r.update_qts ?? 0, date: Math.floor(r.update_date.getTime() / 1000), seq: r.update_seq ?? 0 } }
        : {}),
    }));
  }

  async saveIngestUpdateState(workspaceId: string, state: AccountUpdateState): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.tables.connections}
       SET update_pts = $2, update_qts = $3, update_date = to_timestamp($4), update_seq = $5
       WHERE workspace_id = $1`,
      [workspaceId, state.pts, state.qts, state.date, state.seq]
    );
  }

  async listIngestChannelPts(workspaceId: string): Promise<Array<{ sourceId: string; channelPts: number }>> {
    const res = await this.pool.query<{ source_id: string; channel_pts: number }>(
      `SELECT st.source_id, st.channel_pts FROM ${this.tables.ingestState} st
       JOIN ${this.tables.sources} s ON s.id = st.source_id
       WHERE s.workspace_id = $1 AND st.channel_pts IS NOT NULL`,
      [workspaceId]
    );
    return res.rows.map((r) => ({ sourceId: r.source_id, channelPts: r.channel_pts }));
  }

  async getIngestionOverview(workspaceId: string, options: { gapsSince: Date; gapLimit: number }): Promise<{ chats: IngestionChatStatus[]; recentGaps: IngestionGap[] }> {
    const chats = await this.pool.query<{ telegram_chat_id: string; display_title: string; enabled: boolean; last_received_at: Date | null; last_message_at: Date | null }>(
      `SELECT s.telegram_chat_id, s.display_title, s.enabled, st.last_received_at, st.last_message_at
       FROM ${this.tables.sources} s LEFT JOIN ${this.tables.ingestState} st ON st.source_id = s.id
       WHERE s.workspace_id = $1
       ORDER BY s.enabled DESC, s.display_title ASC`,
      [workspaceId]
    );
    const gaps = await this.pool.query<{ telegram_chat_id: string; display_title: string; gap_from: Date; gap_to: Date; reason: IngestGapReason; skipped_messages: number | null }>(
      `SELECT s.telegram_chat_id, s.display_title, g.gap_from, g.gap_to, g.reason, g.skipped_messages
       FROM ${this.tables.ingestGaps} g JOIN ${this.tables.sources} s ON s.id = g.source_id
       WHERE s.workspace_id = $1 AND g.gap_to >= $2
       ORDER BY g.gap_to DESC, g.detected_at DESC
       LIMIT $3`,
      [workspaceId, options.gapsSince, options.gapLimit]
    );
    return {
      chats: chats.rows.map((r) => ({
        telegramChatId: r.telegram_chat_id,
        displayTitle: r.display_title,
        enabled: r.enabled,
        ...(r.last_received_at ? { lastReceivedAt: iso(r.last_received_at) } : {}),
        ...(r.last_message_at ? { lastMessageAt: iso(r.last_message_at) } : {}),
      })),
      recentGaps: gaps.rows.map((r) => ({
        telegramChatId: r.telegram_chat_id,
        displayTitle: r.display_title,
        gapFrom: iso(r.gap_from),
        gapTo: iso(r.gap_to),
        reason: r.reason,
        ...(r.skipped_messages !== null ? { skippedMessages: r.skipped_messages } : {}),
      })),
    };
  }

  async listIngestionHealth(): Promise<Array<{ connectionStatus: TelegramConnectionStatus; ingestStatus?: IngestStatus; ingestHeartbeatAt?: string }>> {
    const res = await this.pool.query<{ status: TelegramConnectionStatus; ingest_status: IngestStatus | null; ingest_heartbeat_at: Date | null }>(
      `SELECT status, ingest_status, ingest_heartbeat_at FROM ${this.tables.connections}`
    );
    return res.rows.map((r) => ({
      connectionStatus: r.status,
      ...(r.ingest_status ? { ingestStatus: r.ingest_status } : {}),
      ...(r.ingest_heartbeat_at ? { ingestHeartbeatAt: iso(r.ingest_heartbeat_at) } : {}),
    }));
  }

  async saveIngestChannelPts(sourceId: string, channelPts: number | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.tables.ingestState} (source_id, channel_pts, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (source_id) DO UPDATE SET channel_pts = EXCLUDED.channel_pts, updated_at = now()`,
      [sourceId, channelPts]
    );
  }

  async tryAcquireIngestLock(workspaceId: string): Promise<(() => Promise<void>) | undefined> {
    // Session-level advisory lock held on a dedicated connection for as long as the worker owns
    // this workspace; released explicitly or automatically if the connection drops.
    const client = await this.pool.connect();
    const key = `buckslink-ingest:${workspaceId}`;
    try {
      const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [key]);
      if (!res.rows[0]?.locked) {
        client.release();
        return undefined;
      }
    } catch (error) {
      client.release();
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
      } finally {
        client.release();
      }
    };
  }

  async setIngestStatus(workspaceId: string, status: IngestStatus, errorCode?: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.tables.connections}
       SET ingest_status = $2, ingest_heartbeat_at = now(), ingest_error_code = $3
       WHERE workspace_id = $1`,
      [workspaceId, status, errorCode ?? null]
    );
  }

  async recordIngestCheckpoint(sourceId: string, telegramMessageId: string, messageAt: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.tables.ingestState} AS s (source_id, last_message_id, last_message_at, last_received_at, updated_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (source_id) DO UPDATE SET
         last_message_at = CASE WHEN EXCLUDED.last_message_id >= COALESCE(s.last_message_id, 0) THEN EXCLUDED.last_message_at ELSE s.last_message_at END,
         last_message_id = GREATEST(COALESCE(s.last_message_id, 0), EXCLUDED.last_message_id),
         last_received_at = now(),
         updated_at = now()`,
      [sourceId, BigInt(telegramMessageId), new Date(messageAt)]
    );
  }

  async recordIngestGap(gap: { sourceId: string; gapFrom: string; gapTo: string; reason: IngestGapReason; skippedMessages?: number }): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.tables.ingestGaps} (source_id, gap_from, gap_to, reason, skipped_messages) VALUES ($1, $2, $3, $4, $5)`,
      [gap.sourceId, new Date(gap.gapFrom), new Date(gap.gapTo), gap.reason, gap.skippedMessages ?? null]
    );
  }

  /** Test/diagnostic helper: checkpoints for a workspace (no message content). */
  async listIngestCheckpoints(workspaceId: string): Promise<Array<{ sourceId: string; lastMessageId?: string; lastMessageAt?: string; lastReceivedAt?: string }>> {
    const res = await this.pool.query<{ source_id: string; last_message_id: string | null; last_message_at: Date | null; last_received_at: Date | null }>(
      `SELECT st.source_id, st.last_message_id::text, st.last_message_at, st.last_received_at
       FROM ${this.tables.ingestState} st JOIN ${this.tables.sources} s ON s.id = st.source_id
       WHERE s.workspace_id = $1`,
      [workspaceId]
    );
    return res.rows.map((r) => ({
      sourceId: r.source_id,
      ...(r.last_message_id ? { lastMessageId: r.last_message_id } : {}),
      ...(r.last_message_at ? { lastMessageAt: iso(r.last_message_at) } : {}),
      ...(r.last_received_at ? { lastReceivedAt: iso(r.last_received_at) } : {}),
    }));
  }

  /**
   * Erases text, caption, media and event metadata of the given messages and of their revisions, plus
   * verbatim evidence spans in signal revisions sourced from them. Keeps the rows (tombstones) so
   * foreign keys from signals stay valid. Runs on the caller's transaction client.
   */
  private async purgeMessageContent(client: import('pg').PoolClient, messageIds: string[], deletedAtSource: boolean): Promise<void> {
    if (messageIds.length === 0) return;
    await client.query(
      `UPDATE ${this.tables.messages}
       SET content = NULL, media_metadata = NULL, raw_event_metadata = '{}'::jsonb,
           content_purged_at = COALESCE(content_purged_at, now())
           ${deletedAtSource ? ', deleted_at_source = COALESCE(deleted_at_source, now())' : ''}
       WHERE id = ANY($1::uuid[])`,
      [messageIds]
    );
    await client.query(
      `UPDATE ${this.tables.revisions}
       SET content_snapshot = NULL, event_metadata = '{}'::jsonb, content_purged_at = COALESCE(content_purged_at, now())
       WHERE message_id = ANY($1::uuid[])`,
      [messageIds]
    );
    await client.query(
      `UPDATE ${this.tables.signalRevisions}
       SET structured_interpretation = jsonb_set(structured_interpretation, '{evidence,spans}', '[]'::jsonb, true)
       WHERE source_message_id = ANY($1::uuid[]) AND structured_interpretation ? 'evidence'`,
      [messageIds]
    );
  }

  async applySourceDeletion(workspaceId: string, deletion: { sourceTelegramChatId?: string; telegramMessageIds: string[] }): Promise<DeletionResult> {
    const ids = deletion.telegramMessageIds.filter((id) => /^[1-9]\d{0,19}$/.test(id));
    if (ids.length === 0) return { messagesPurged: 0, signalsMarkedDeleted: 0 };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Channel deletions name their chat. Basic-group deletions do not (message IDs are account-wide
      // for basic groups), so they match the workspace's basic-group sources: marked IDs in (-1e12, 0).
      const targets = await client.query<{ id: string }>(
        `SELECT m.id FROM ${this.tables.messages} m
         JOIN ${this.tables.sources} s ON s.id = m.source_id
         WHERE s.workspace_id = $1
           AND m.telegram_message_id = ANY($2::bigint[])
           AND (
             ($3::bigint IS NOT NULL AND s.telegram_chat_id = $3::bigint)
             OR ($3::bigint IS NULL AND s.telegram_chat_id < 0 AND s.telegram_chat_id > -1000000000000)
           )
         FOR UPDATE OF m`,
        [workspaceId, ids, deletion.sourceTelegramChatId ?? null]
      );
      const messageIds = targets.rows.map((r) => r.id);
      await this.purgeMessageContent(client, messageIds, true);
      const marked = messageIds.length === 0 ? { rowCount: 0 } : await client.query(
        `UPDATE ${this.tables.signals} SET lifecycle_status = 'SOURCE_DELETED', updated_at = now()
         WHERE root_message_id = ANY($1::uuid[]) AND lifecycle_status <> 'SOURCE_DELETED'`,
        [messageIds]
      );
      await client.query('COMMIT');
      return { messagesPurged: messageIds.length, signalsMarkedDeleted: marked.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async runRetention(options: { now: Date; retentionDays: number; dryRun?: boolean }): Promise<RetentionResult> {
    const cutoff = new Date(options.now.getTime() - options.retentionDays * 24 * 60 * 60 * 1000);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 1. Signals not updated within the window, with their revisions (R2).
      const expiredSignals = await client.query<{ id: string }>(
        `SELECT id FROM ${this.tables.signals} WHERE updated_at < $1 FOR UPDATE`, [cutoff]
      );
      const signalIds = expiredSignals.rows.map((r) => r.id);
      const revisionsDeleted = signalIds.length === 0 ? { rowCount: 0 } : await client.query(
        `DELETE FROM ${this.tables.signalRevisions} WHERE signal_id = ANY($1::uuid[])`, [signalIds]
      );
      if (signalIds.length > 0) await client.query(`DELETE FROM ${this.tables.signals} WHERE id = ANY($1::uuid[])`, [signalIds]);

      // 2. Expired messages no longer referenced by any remaining signal or signal revision (R1).
      const deletable = await client.query<{ id: string }>(
        `SELECT m.id FROM ${this.tables.messages} m
         WHERE m.received_at < $1
           AND NOT EXISTS (SELECT 1 FROM ${this.tables.signals} s WHERE s.root_message_id = m.id)
           AND NOT EXISTS (SELECT 1 FROM ${this.tables.signalRevisions} r WHERE r.source_message_id = m.id)
         FOR UPDATE OF m`,
        [cutoff]
      );
      const deleteIds = deletable.rows.map((r) => r.id);
      if (deleteIds.length > 0) {
        await client.query(`DELETE FROM ${this.tables.revisions} WHERE message_id = ANY($1::uuid[])`, [deleteIds]);
        await client.query(`DELETE FROM ${this.tables.messages} WHERE id = ANY($1::uuid[])`, [deleteIds]);
      }

      // 3. Expired messages still referenced by a live signal: keep a tombstone, erase the content.
      const toTombstone = await client.query<{ id: string }>(
        `SELECT id FROM ${this.tables.messages} WHERE received_at < $1 AND content_purged_at IS NULL FOR UPDATE`, [cutoff]
      );
      const tombstoneIds = toTombstone.rows.map((r) => r.id);
      await this.purgeMessageContent(client, tombstoneIds, false);

      // 4. Gap log entries older than the window.
      const gaps = await client.query(`DELETE FROM ${this.tables.ingestGaps} WHERE detected_at < $1`, [cutoff]);

      await client.query(options.dryRun ? 'ROLLBACK' : 'COMMIT');
      return {
        signalsDeleted: signalIds.length,
        signalRevisionsDeleted: revisionsDeleted.rowCount ?? 0,
        messagesDeleted: deleteIds.length,
        messagesTombstoned: tombstoneIds.length,
        gapsDeleted: gaps.rowCount ?? 0,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async health(): Promise<boolean> {
    try { await this.pool.query(`SELECT 1 FROM ${this.tables.sources} LIMIT 1`); return true; } catch { return false; }
  }
  async close(): Promise<void> { await this.pool.end(); }
}
