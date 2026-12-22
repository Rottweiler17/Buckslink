import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { Direction, EntryDecision, EntryStyle, SignalRevisionRecord, StoredSignal } from '../../../packages/contracts/src/signal.js';
import type { AuthSession, UserSummary, Workspace, WorkspaceRole } from '../../../packages/contracts/src/auth.js';
import type { DiscoveredChannel, TelegramConnectionStatus } from '../../../packages/contracts/src/telegram-discovery.js';
import type { IngestionChatStatus, IngestionGap } from '../../../packages/contracts/src/telegram-ingestion.js';

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

export interface StoredSource extends SourceInput {
  id: string;
  /** How AT_PRICE entries from this chat are read (telegram_sources.configuration.entryStyle). */
  entryStyle: EntryStyle;
  workspaceId?: string;
  createdAt: string;
  updatedAt: string;
}
export interface StoredMessage {
  id: string;
  sourceId: string;
  workspaceId?: string;
  telegramMessageId: string;
  replyToTelegramMessageId?: string;
  content?: string;
  messageAt: string;
  editedAt?: string;
  media?: { kind: string; reference: string };
  metadata: Record<string, string | number | boolean | null>;
  receivedAt: string;
  /** Set when Telegram reported the message deleted (migration 007). */
  deletedAtSource?: string;
  /** Set when text, caption and metadata were erased (deletion or 90-day retention). */
  contentPurgedAt?: string;
  /** Source chat of the message (filled by listMessages for display; not stored on the message). */
  sourceTelegramChatId?: string;
  sourceTitle?: string;
}
export interface StoredRevision { messageId: string; revisionNumber: number; content?: string; editedAt?: string; createdAt: string }
export interface IngestedMessage {
  message: StoredMessage;
  revision: StoredRevision;
  operation: 'inserted' | 'edited' | 'duplicate';
  signal?: StoredSignal;
  signalRevision?: SignalRevisionRecord;
}

export interface StoredTelegramConnection {
  id: string;
  workspaceId: string;
  telegramUserId?: string;
  phoneNumber: string;
  firstName?: string;
  username?: string;
  sessionEncrypted?: string;
  status: TelegramConnectionStatus;
  errorMessage?: string;
  flowStateEncrypted?: string;
  flowExpiresAt?: string;
  attemptCount?: number;
  /** 5B ingestion worker status (migration 006); undefined if the worker never ran. */
  ingestStatus?: IngestStatus;
  ingestHeartbeatAt?: string;
  ingestErrorCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeletionResult {
  messagesPurged: number;
  signalsMarkedDeleted: number;
}

export interface RetentionResult {
  signalsDeleted: number;
  signalRevisionsDeleted: number;
  messagesDeleted: number;
  messagesTombstoned: number;
  gapsDeleted: number;
}

/** Retention policy R1/R2: Telegram-derived messages and signals are kept 90 days. */
export const RETENTION_DAYS = 90;

export type IngestStatus = 'STARTING' | 'RUNNING' | 'CATCHING_UP' | 'BACKOFF' | 'STOPPED' | 'ERROR';
export type IngestGapReason = 'CATCHUP_TIME_LIMIT' | 'CATCHUP_COUNT_LIMIT' | 'UPDATE_STATE_LOST' | 'WORKER_STOPPED';

/** MTProto account-level update state (`updates.state`); `date` is Unix seconds. Step 3b. */
export interface AccountUpdateState {
  pts: number;
  qts: number;
  date: number;
  seq: number;
}

export interface IngestTarget {
  workspaceId: string;
  sessionEncrypted: string;
  ingestHeartbeatAt?: string;
  /** Stored account update position (telegram_connections.update_*), if the worker has saved one. */
  updateState?: AccountUpdateState;
}

export interface UpsertConnectionInput {
  workspaceId: string;
  telegramUserId?: string;
  phoneNumber: string;
  firstName?: string;
  username?: string;
  sessionEncrypted?: string;
  status: TelegramConnectionStatus;
  errorMessage?: string;
  flowStateEncrypted?: string;
  flowExpiresAt?: string;
  attemptCount?: number;
}

export interface ObservatoryRepository {
  upsertSource(source: SourceInput, workspaceId?: string): Promise<StoredSource>;
  getSource?(telegramChatId: string, workspaceId?: string): Promise<StoredSource | undefined>;
  listSources?(limit?: number, workspaceId?: string): Promise<StoredSource[]>;
  /** Sets one chat's entry style. Returns undefined if the workspace has no such source. */
  setSourceEntryStyle?(workspaceId: string, telegramChatId: string, entryStyle: EntryStyle): Promise<StoredSource | undefined>;
  /**
   * Saves the LIMIT/MARKET decision for an AT_PRICE signal, once. Returns false if the signal is gone,
   * already decided, or its entry or direction changed while the price was being fetched.
   */
  saveEntryDecision?(workspaceId: string, signalId: string, expected: { direction: Direction; price: string }, decision: EntryDecision): Promise<boolean>;
  ingest(event: TelegramMessageEvent, workspaceId?: string): Promise<IngestedMessage | undefined>;
  listMessages(limit: number, workspaceId?: string): Promise<StoredMessage[]>;
  listSignals(limit?: number, workspaceId?: string): Promise<StoredSignal[]>;
  getSignal(id: string, workspaceId?: string): Promise<StoredSignal | undefined>;
  health(): Promise<boolean>;
  close(): Promise<void>;

  // Tenancy & RBAC
  getWorkspace?(id: string): Promise<Workspace | undefined>;
  getWorkspaceBySlug?(slug: string): Promise<Workspace | undefined>;
  listWorkspacesForUser?(userId: string): Promise<Array<{ workspace: Workspace; role: WorkspaceRole }>>;
  getUserByEmail?(email: string): Promise<(UserSummary & { passwordHash: string }) | undefined>;
  getUserById?(id: string): Promise<UserSummary | undefined>;
  /** Current role of an active member, or undefined if not a member or the user is inactive. */
  getWorkspaceRole?(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined>;
  createSession?(session: AuthSession): Promise<AuthSession>;
  getSession?(sessionId: string): Promise<AuthSession | undefined>;
  revokeSession?(sessionId: string): Promise<boolean>;
  getUserWithPasswordById?(id: string): Promise<(UserSummary & { passwordHash: string }) | undefined>;
  updateUserPassword?(userId: string, newPasswordHash: string): Promise<void>;
  revokeAllUserSessions?(userId: string): Promise<number>;

  // Milestone 5A: Telegram connection and channel discovery
  getConnection?(workspaceId: string): Promise<StoredTelegramConnection | undefined>;
  upsertConnection?(conn: UpsertConnectionInput): Promise<StoredTelegramConnection>;
  deleteConnection?(workspaceId: string): Promise<void>;
  /**
   * Atomically removes the workspace's Telegram account footprint: the connection row, the
   * discovered-channel directory, and the allowlist flag of sources that came from it
   * (sources are disabled, not deleted, because stored messages and signals reference them).
   */
  disconnectTelegram?(workspaceId: string): Promise<{ channelsRemoved: number; sourcesDisabled: number }>;
  listDiscoveredChannels?(workspaceId: string): Promise<DiscoveredChannel[]>;
  saveDiscoveredChannels?(workspaceId: string, channels: Array<Omit<DiscoveredChannel, 'id' | 'workspaceId' | 'isSelected' | 'discoveredAt'>>): Promise<DiscoveredChannel[]>;
  selectChannel?(workspaceId: string, telegramChatId: string, selected: boolean): Promise<DiscoveredChannel>;
  incrementConnectionAttempts?(workspaceId: string, maxAttempts?: number): Promise<{ attemptCount: number; invalidated: boolean }>;

  // Milestone 5B: ingestion worker (ADR-003; migration 006)
  /** CONNECTED workspaces with a stored session: the accounts the worker should listen on. */
  listIngestTargets?(): Promise<IngestTarget[]>;
  /** Single-owner guard per workspace. Returns a release function, or undefined if another worker holds it. */
  tryAcquireIngestLock?(workspaceId: string): Promise<(() => Promise<void>) | undefined>;
  /** Writes worker status and heartbeat (now) on the connection row; no-op if the connection is gone. */
  setIngestStatus?(workspaceId: string, status: IngestStatus, errorCode?: string): Promise<void>;
  /** Advances the per-source checkpoint (never moves backwards). */
  recordIngestCheckpoint?(sourceId: string, telegramMessageId: string, messageAt: string): Promise<void>;
  recordIngestGap?(gap: { sourceId: string; gapFrom: string; gapTo: string; reason: IngestGapReason; skippedMessages?: number }): Promise<void>;
  // Step 3b: bounded gap recovery position (no message content)
  /** Saves the account update position on the connection row; no-op if the connection is gone. */
  saveIngestUpdateState?(workspaceId: string, state: AccountUpdateState): Promise<void>;
  /** Stored channel `pts` per source of the workspace (sources without one are omitted). */
  listIngestChannelPts?(workspaceId: string): Promise<Array<{ sourceId: string; channelPts: number }>>;
  /** Saves (or clears, with null) one source's channel `pts`. */
  saveIngestChannelPts?(sourceId: string, channelPts: number | null): Promise<void>;
  // Step 5: status display (no message content)
  /** Per-source activity and the gaps that ended since `gapsSince` (newest first, at most `gapLimit`). */
  getIngestionOverview?(workspaceId: string, options: { gapsSince: Date; gapLimit: number }): Promise<{ chats: IngestionChatStatus[]; recentGaps: IngestionGap[] }>;
  /** Connection and worker status of every Telegram connection, for the public /health aggregate (no IDs). */
  listIngestionHealth?(): Promise<Array<{ connectionStatus: TelegramConnectionStatus; ingestStatus?: IngestStatus; ingestHeartbeatAt?: string }>>;

  // Milestone 5B step 4: deletion handling and retention (retention policy §3–§4)
  /**
   * Applies a Telegram deletion: immediately purges text, captions, metadata and evidence spans of the
   * matching messages (leaving tombstones) and marks signals rooted on them SOURCE_DELETED.
   * Without a chat ID (basic-group deletions), matches the workspace's basic-group sources.
   */
  applySourceDeletion?(workspaceId: string, deletion: { sourceTelegramChatId?: string; telegramMessageIds: string[] }): Promise<DeletionResult>;
  /** Runs the 90-day retention purge across all workspaces. With dryRun, counts without changing anything. */
  runRetention?(options: { now: Date; retentionDays: number; dryRun?: boolean }): Promise<RetentionResult>;
}
