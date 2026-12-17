import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { SignalRevisionRecord, StoredSignal } from '../../../packages/contracts/src/signal.js';
import type { AuthSession, UserSummary, Workspace, WorkspaceRole } from '../../../packages/contracts/src/auth.js';
import type { DiscoveredChannel, TelegramConnectionStatus } from '../../../packages/contracts/src/telegram-discovery.js';

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

export interface StoredSource extends SourceInput {
  id: string;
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
  createdAt: string;
  updatedAt: string;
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
}
