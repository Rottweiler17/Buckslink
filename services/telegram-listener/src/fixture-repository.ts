import { randomUUID } from 'node:crypto';
import { DEFAULT_ENTRY_STYLE, type Direction, type EntryDecision, type EntryStyle, type SignalRevisionRecord, type StoredSignal } from '../../../packages/contracts/src/signal.js';
import type { SourceInput, TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { AuthSession, UserSummary, Workspace, WorkspaceMember, WorkspaceRole } from '../../../packages/contracts/src/auth.js';
import type { DiscoveredChannel, TelegramConnectionStatus } from '../../../packages/contracts/src/telegram-discovery.js';
import type { IngestionChatStatus, IngestionGap } from '../../../packages/contracts/src/telegram-ingestion.js';
import { hashPassword } from '../../api/src/auth.js';
import { SignalContextResolver } from '../../signal-engine/src/context-resolver.js';
import {
  DEFAULT_WORKSPACE_ID,
  type IngestedMessage,
  type DeletionResult,
  type AccountUpdateState,
  type IngestGapReason,
  type IngestStatus,
  type IngestTarget,
  type RetentionResult,
  type ObservatoryRepository,
  type StoredMessage,
  type StoredRevision,
  type StoredSource,
  type StoredTelegramConnection,
  type UpsertConnectionInput,
} from './repository.js';

type FixtureState = { source: StoredSource; message: StoredMessage; revisions: StoredRevision[] };

/** In-memory repository used for test fixtures and local demo mode. */
export class FixtureObservatoryRepository implements ObservatoryRepository {
  private readonly sources = new Map<string, StoredSource>();
  private readonly messages = new Map<string, FixtureState>();
  private readonly signals = new Map<string, { signal: StoredSignal; revisions: SignalRevisionRecord[]; workspaceId: string }>();
  private readonly resolver = new SignalContextResolver();

  // Tenancy & RBAC stores
  private readonly workspaces = new Map<string, Workspace>();
  private readonly users = new Map<string, UserSummary & { passwordHash: string }>();
  private readonly members = new Map<string, WorkspaceMember>();
  private readonly sessions = new Map<string, AuthSession>();

  // Telegram Connection & Discovery stores
  private readonly connections = new Map<string, StoredTelegramConnection>();
  // 5B ingestion state (mirrors migration 006); exposed read-only for tests.
  readonly ingestCheckpoints = new Map<string, { lastMessageId: string; lastMessageAt: string; lastReceivedAt: string }>();
  readonly ingestGaps: Array<{ sourceId: string; gapFrom: string; gapTo: string; reason: IngestGapReason; skippedMessages?: number }> = [];
  private readonly ingestLocks = new Set<string>();
  /** Step 3b: update positions (no content). Public for tests. */
  readonly ingestUpdateStates = new Map<string, AccountUpdateState>();
  readonly ingestChannelPts = new Map<string, number>();
  private readonly discoveredChannels = new Map<string, DiscoveredChannel>();

  constructor() {
    this.seedDefaultTenancy();
  }

  private seedDefaultTenancy(): void {
    const now = new Date().toISOString();
    // Default Workspace
    this.workspaces.set(DEFAULT_WORKSPACE_ID, {
      id: DEFAULT_WORKSPACE_ID,
      slug: 'default',
      name: 'Default Primary Workspace',
      createdAt: now,
      updatedAt: now,
    });

    // Default Users (Password: Password123!)
    const salt = '73616c74797365637265743132333435';
    const pwdHash = hashPassword('Password123!', salt);

    const adminUser: UserSummary & { passwordHash: string } = {
      id: '00000000-0000-0000-0000-000000000010',
      email: 'admin@buckslink.local',
      fullName: 'System Administrator',
      isActive: true,
      createdAt: now,
      passwordHash: pwdHash,
    };
    const operatorUser: UserSummary & { passwordHash: string } = {
      id: '00000000-0000-0000-0000-000000000011',
      email: 'operator@buckslink.local',
      fullName: 'Platform Operator',
      isActive: true,
      createdAt: now,
      passwordHash: pwdHash,
    };
    const viewerUser: UserSummary & { passwordHash: string } = {
      id: '00000000-0000-0000-0000-000000000012',
      email: 'viewer@buckslink.local',
      fullName: 'Audit Viewer',
      isActive: true,
      createdAt: now,
      passwordHash: pwdHash,
    };

    this.users.set(adminUser.id, adminUser);
    this.users.set(operatorUser.id, operatorUser);
    this.users.set(viewerUser.id, viewerUser);

    // Workspace Memberships
    this.members.set(`${DEFAULT_WORKSPACE_ID}:${adminUser.id}`, {
      id: '00000000-0000-0000-0000-000000000020',
      workspaceId: DEFAULT_WORKSPACE_ID,
      userId: adminUser.id,
      role: 'ADMIN',
      createdAt: now,
    });
    this.members.set(`${DEFAULT_WORKSPACE_ID}:${operatorUser.id}`, {
      id: '00000000-0000-0000-0000-000000000021',
      workspaceId: DEFAULT_WORKSPACE_ID,
      userId: operatorUser.id,
      role: 'OPERATOR',
      createdAt: now,
    });
    this.members.set(`${DEFAULT_WORKSPACE_ID}:${viewerUser.id}`, {
      id: '00000000-0000-0000-0000-000000000022',
      workspaceId: DEFAULT_WORKSPACE_ID,
      userId: viewerUser.id,
      role: 'VIEWER',
      createdAt: now,
    });
  }

  async upsertSource(source: SourceInput, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource> {
    const key = `${workspaceId}:${source.telegramChatId}`;
    const existing = this.sources.get(key);
    const now = new Date().toISOString();
    const saved: StoredSource = existing
      ? { ...existing, workspaceId, displayTitle: source.displayTitle, enabled: source.enabled, updatedAt: now }
      : { ...source, id: randomUUID(), workspaceId, entryStyle: DEFAULT_ENTRY_STYLE, createdAt: now, updatedAt: now };
    this.sources.set(key, saved);
    return saved;
  }

  async getSource(telegramChatId: string, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource | undefined> {
    const key = `${workspaceId}:${telegramChatId}`;
    return this.sources.get(key);
  }

  async setSourceEntryStyle(workspaceId: string, telegramChatId: string, entryStyle: EntryStyle): Promise<StoredSource | undefined> {
    const key = `${workspaceId}:${telegramChatId}`;
    const existing = this.sources.get(key);
    if (!existing) return undefined;
    const updated: StoredSource = { ...existing, entryStyle, updatedAt: new Date().toISOString() };
    this.sources.set(key, updated);
    return updated;
  }

  async listSources(limit = 100, workspaceId = DEFAULT_WORKSPACE_ID): Promise<StoredSource[]> {
    const results: StoredSource[] = [];
    for (const [key, source] of this.sources.entries()) {
      if (key.startsWith(`${workspaceId}:`)) {
        results.push(source);
      }
    }
    return results.slice(0, limit);
  }

  async saveEntryDecision(workspaceId: string, signalId: string, expected: { direction: Direction; price: string }, decision: EntryDecision): Promise<boolean> {
    const stored = this.signals.get(signalId);
    if (!stored || stored.workspaceId !== workspaceId || stored.signal.lifecycleStatus === 'SOURCE_DELETED') return false;
    const entry = stored.signal.entrySpecification;
    if (stored.signal.direction !== expected.direction || entry.type !== 'AT_PRICE' || entry.price !== expected.price || entry.decision) return false;
    this.signals.set(signalId, { ...stored, signal: { ...stored.signal, entrySpecification: { ...entry, decision } } });
    return true;
  }

  async ingest(event: TelegramMessageEvent, workspaceId = DEFAULT_WORKSPACE_ID): Promise<IngestedMessage | undefined> {
    const sourceKey = `${workspaceId}:${event.sourceTelegramChatId}`;
    const source = this.sources.get(sourceKey) ?? this.sources.get(event.sourceTelegramChatId);
    if (!source?.enabled) return undefined;
    const key = `${source.id}:${event.telegramMessageId}`;
    const existing = this.messages.get(key);
    if (event.kind === 'new' && existing) {
      return { message: existing.message, revision: existing.revisions.at(-1)!, operation: 'duplicate' };
    }
    if (event.kind === 'edit' && !existing) return undefined;
    const content = event.text ?? event.caption;
    if (event.kind === 'edit' && existing) {
      if (existing.message.content === content && existing.message.editedAt === event.editedAt) {
        return { message: existing.message, revision: existing.revisions.at(-1)!, operation: 'duplicate' };
      }
      if (existing.message.editedAt && event.editedAt && new Date(event.editedAt) <= new Date(existing.message.editedAt)) {
        return { message: existing.message, revision: existing.revisions.at(-1)!, operation: 'duplicate' };
      }
    }
    const now = new Date().toISOString();
    const message: StoredMessage = existing
      ? { ...existing.message, workspaceId, ...(content ? { content } : {}), ...(event.editedAt ? { editedAt: event.editedAt } : {}), ...(event.media ? { media: event.media } : {}), metadata: event.metadata ?? {} }
      : { id: randomUUID(), sourceId: source.id, workspaceId, telegramMessageId: event.telegramMessageId, ...(event.replyToTelegramMessageId ? { replyToTelegramMessageId: event.replyToTelegramMessageId } : {}), ...(content ? { content } : {}), messageAt: event.messageAt, ...(event.editedAt ? { editedAt: event.editedAt } : {}), ...(event.media ? { media: event.media } : {}), metadata: event.metadata ?? {}, receivedAt: now };
    const revision: StoredRevision = { messageId: message.id, revisionNumber: (existing?.revisions.length ?? 0) + 1, ...(content ? { content } : {}), ...(event.editedAt ? { editedAt: event.editedAt } : {}), createdAt: now };
    this.messages.set(key, { source, message, revisions: [...(existing?.revisions ?? []), revision] });

    // Context resolution scoped to active signals in this workspace
    const activeSignals = [...this.signals.values()]
      .filter((s) => s.workspaceId === workspaceId)
      .map((s) => s.signal);

    const resolution = this.resolver.resolveMessage(
      {
        sourceId: source.id,
        telegramMessageId: event.telegramMessageId,
        replyToTelegramMessageId: event.replyToTelegramMessageId,
        content,
        messageAt: event.messageAt,
        editedAt: event.editedAt,
      },
      activeSignals,
    );

    let resolvedSignal: StoredSignal | undefined;
    let resolvedRevision: SignalRevisionRecord | undefined;

    if (resolution.signal && resolution.revision) {
      resolvedSignal = resolution.signal;
      resolvedRevision = resolution.revision;
      const existingEntry = this.signals.get(resolution.signal.id);
      this.signals.set(resolution.signal.id, {
        signal: resolution.signal,
        revisions: [...(existingEntry?.revisions ?? []), resolution.revision],
        workspaceId,
      });
    }

    return {
      message,
      revision,
      operation: existing ? 'edited' : 'inserted',
      signal: resolvedSignal,
      signalRevision: resolvedRevision,
    };
  }

  async listMessages(limit: number, workspaceId?: string): Promise<StoredMessage[]> {
    return [...this.messages.values()]
      .filter(({ message }) => !workspaceId || message.workspaceId === workspaceId || !message.workspaceId)
      .map(({ message }) => {
        const source = [...this.sources.values()].find((s) => s.id === message.sourceId);
        return source ? { ...message, sourceTelegramChatId: source.telegramChatId, sourceTitle: source.displayTitle } : message;
      })
      .sort((left, right) => right.messageAt.localeCompare(left.messageAt))
      .slice(0, limit);
  }

  async listSignals(limit = 50, workspaceId?: string): Promise<StoredSignal[]> {
    return [...this.signals.values()]
      .filter((entry) => !workspaceId || entry.workspaceId === workspaceId)
      .map(({ signal, revisions }) => ({ ...signal, revisions }))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, limit);
  }

  async getSignal(id: string, workspaceId?: string): Promise<StoredSignal | undefined> {
    const entry = this.signals.get(id);
    if (!entry) return undefined;
    if (workspaceId && entry.workspaceId !== workspaceId) return undefined;
    return { ...entry.signal, revisions: entry.revisions };
  }

  // Tenancy & RBAC methods
  async getWorkspace(id: string): Promise<Workspace | undefined> {
    return this.workspaces.get(id);
  }

  async getWorkspaceBySlug(slug: string): Promise<Workspace | undefined> {
    for (const ws of this.workspaces.values()) {
      if (ws.slug === slug) return ws;
    }
    return undefined;
  }

  async createWorkspace(slug: string, name: string): Promise<Workspace> {
    const now = new Date().toISOString();
    const ws: Workspace = { id: randomUUID(), slug, name, createdAt: now, updatedAt: now };
    this.workspaces.set(ws.id, ws);
    return ws;
  }

  async addWorkspaceMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMember> {
    const now = new Date().toISOString();
    const member: WorkspaceMember = { id: randomUUID(), workspaceId, userId, role, createdAt: now };
    this.members.set(`${workspaceId}:${userId}`, member);
    return member;
  }

  async getWorkspaceRole(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined> {
    const member = this.members.get(`${workspaceId}:${userId}`);
    if (!member) return undefined;
    const user = this.users.get(userId);
    if (user && !user.isActive) return undefined;
    return member.role;
  }

  async listWorkspacesForUser(userId: string): Promise<Array<{ workspace: Workspace; role: WorkspaceRole }>> {
    const result: Array<{ workspace: Workspace; role: WorkspaceRole }> = [];
    for (const member of this.members.values()) {
      if (member.userId === userId) {
        const ws = this.workspaces.get(member.workspaceId);
        if (ws) result.push({ workspace: ws, role: member.role });
      }
    }
    return result;
  }

  async getUserByEmail(email: string): Promise<(UserSummary & { passwordHash: string }) | undefined> {
    const normalized = email.trim().toLowerCase();
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === normalized) return user;
    }
    return undefined;
  }

  async getUserById(id: string): Promise<UserSummary | undefined> {
    const user = this.users.get(id);
    if (!user) return undefined;
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      createdAt: user.createdAt,
    };
  }

  async createSession(session: AuthSession): Promise<AuthSession> {
    this.sessions.set(session.id, { ...session });
    return session;
  }

  async getSession(sessionId: string): Promise<AuthSession | undefined> {
    return this.sessions.get(sessionId);
  }

  async revokeSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.revokedAt = new Date().toISOString();
    return true;
  }

  async getUserWithPasswordById(id: string): Promise<(UserSummary & { passwordHash: string }) | undefined> {
    return this.users.get(id);
  }

  async updateUserPassword(userId: string, newPasswordHash: string): Promise<void> {
    const user = this.users.get(userId);
    if (!user) throw new Error('User not found');
    user.passwordHash = newPasswordHash;
  }

  async revokeAllUserSessions(userId: string): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const session of this.sessions.values()) {
      if (session.userId === userId && !session.revokedAt) {
        session.revokedAt = now;
        count++;
      }
    }
    return count;
  }

  async getConnection(workspaceId: string): Promise<StoredTelegramConnection | undefined> {
    return this.connections.get(workspaceId);
  }

  async upsertConnection(conn: UpsertConnectionInput): Promise<StoredTelegramConnection> {
    const now = new Date().toISOString();
    const existing = this.connections.get(conn.workspaceId);
    const saved: StoredTelegramConnection = {
      id: existing?.id ?? randomUUID(),
      workspaceId: conn.workspaceId,
      telegramUserId: conn.telegramUserId,
      phoneNumber: conn.phoneNumber,
      firstName: conn.firstName,
      username: conn.username,
      sessionEncrypted: conn.sessionEncrypted,
      status: conn.status,
      errorMessage: conn.errorMessage,
      flowStateEncrypted: conn.flowStateEncrypted,
      flowExpiresAt: conn.flowExpiresAt,
      attemptCount: conn.attemptCount ?? (conn.status === 'PENDING_AUTH' ? 0 : existing?.attemptCount ?? 0),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.connections.set(conn.workspaceId, saved);
    return saved;
  }

  async incrementConnectionAttempts(workspaceId: string, maxAttempts = 5): Promise<{ attemptCount: number; invalidated: boolean }> {
    const existing = this.connections.get(workspaceId);
    if (!existing || !['PENDING_AUTH', 'REQUIRES_2FA'].includes(existing.status)) {
      const count = existing?.attemptCount ?? maxAttempts;
      return { attemptCount: count, invalidated: true };
    }
    const newCount = (existing.attemptCount ?? 0) + 1;
    const invalidated = newCount >= maxAttempts;
    const updated: StoredTelegramConnection = {
      ...existing,
      attemptCount: newCount,
      status: invalidated ? 'ERROR' : existing.status,
      flowStateEncrypted: invalidated ? undefined : existing.flowStateEncrypted,
      errorMessage: invalidated ? 'Too many failed verification attempts. Flow invalidated.' : existing.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    this.connections.set(workspaceId, updated);
    return { attemptCount: newCount, invalidated };
  }

  async deleteConnection(workspaceId: string): Promise<void> {
    this.connections.delete(workspaceId);
  }

  async disconnectTelegram(workspaceId: string): Promise<{ channelsRemoved: number; sourcesDisabled: number }> {
    let channelsRemoved = 0;
    let sourcesDisabled = 0;
    const now = new Date().toISOString();
    for (const [key, channel] of [...this.discoveredChannels.entries()]) {
      if (!key.startsWith(`${workspaceId}:`)) continue;
      const source = this.sources.get(`${workspaceId}:${channel.telegramChatId}`);
      if (source?.enabled) {
        source.enabled = false;
        source.updatedAt = now;
        sourcesDisabled += 1;
      }
      this.discoveredChannels.delete(key);
      channelsRemoved += 1;
    }
    for (const [key, source] of this.sources.entries()) {
      if (key.startsWith(`${workspaceId}:`)) {
        this.ingestCheckpoints.delete(source.id);
        this.ingestChannelPts.delete(source.id);
      }
    }
    this.ingestUpdateStates.delete(workspaceId);
    this.connections.delete(workspaceId);
    return { channelsRemoved, sourcesDisabled };
  }

  async listDiscoveredChannels(workspaceId: string): Promise<DiscoveredChannel[]> {
    const channels: DiscoveredChannel[] = [];
    for (const [key, c] of this.discoveredChannels.entries()) {
      if (key.startsWith(`${workspaceId}:`)) {
        const sourceKey = `${workspaceId}:${c.telegramChatId}`;
        const source = this.sources.get(sourceKey);
        channels.push({
          ...c,
          isSelected: Boolean(source?.enabled),
        });
      }
    }
    return channels.sort((a, b) => a.title.localeCompare(b.title));
  }

  async saveDiscoveredChannels(
    workspaceId: string,
    channels: Array<Omit<DiscoveredChannel, 'id' | 'workspaceId' | 'isSelected' | 'discoveredAt'>>
  ): Promise<DiscoveredChannel[]> {
    const now = new Date().toISOString();
    for (const c of channels) {
      const key = `${workspaceId}:${c.telegramChatId}`;
      const existing = this.discoveredChannels.get(key);
      const saved: DiscoveredChannel = {
        ...c,
        id: existing?.id ?? randomUUID(),
        workspaceId,
        isSelected: existing?.isSelected ?? false,
        discoveredAt: existing?.discoveredAt ?? now,
      };
      this.discoveredChannels.set(key, saved);
    }
    return this.listDiscoveredChannels(workspaceId);
  }

  async selectChannel(workspaceId: string, telegramChatId: string, selected: boolean): Promise<DiscoveredChannel> {
    const key = `${workspaceId}:${telegramChatId}`;
    const channel = this.discoveredChannels.get(key);
    if (!channel) {
      throw new Error(`Channel with telegramChatId ${telegramChatId} not found in discovered directory.`);
    }

    if (selected) {
      await this.upsertSource(
        {
          telegramChatId: channel.telegramChatId,
          displayTitle: channel.title,
          enabled: true,
        },
        workspaceId
      );
    } else {
      const source = this.sources.get(key);
      if (source) {
        source.enabled = false;
        source.updatedAt = new Date().toISOString();
      }
    }

    const updated: DiscoveredChannel = { ...channel, isSelected: selected };
    this.discoveredChannels.set(key, updated);
    return updated;
  }

  async listIngestTargets(): Promise<IngestTarget[]> {
    return [...this.connections.values()]
      .filter((c) => c.status === 'CONNECTED' && c.sessionEncrypted)
      .map((c) => ({
        workspaceId: c.workspaceId,
        sessionEncrypted: c.sessionEncrypted as string,
        ...(c.ingestHeartbeatAt ? { ingestHeartbeatAt: c.ingestHeartbeatAt } : {}),
        ...(this.ingestUpdateStates.has(c.workspaceId) ? { updateState: { ...(this.ingestUpdateStates.get(c.workspaceId) as AccountUpdateState) } } : {}),
      }));
  }

  async saveIngestUpdateState(workspaceId: string, state: AccountUpdateState): Promise<void> {
    if (!this.connections.has(workspaceId)) return;
    this.ingestUpdateStates.set(workspaceId, { ...state });
  }

  async listIngestChannelPts(workspaceId: string): Promise<Array<{ sourceId: string; channelPts: number }>> {
    const result: Array<{ sourceId: string; channelPts: number }> = [];
    for (const [key, source] of this.sources.entries()) {
      const pts = this.ingestChannelPts.get(source.id);
      if (key.startsWith(`${workspaceId}:`) && pts !== undefined) result.push({ sourceId: source.id, channelPts: pts });
    }
    return result;
  }

  async getIngestionOverview(workspaceId: string, options: { gapsSince: Date; gapLimit: number }): Promise<{ chats: IngestionChatStatus[]; recentGaps: IngestionGap[] }> {
    const sources = [...this.sources.entries()].filter(([key]) => key.startsWith(`${workspaceId}:`)).map(([, source]) => source);
    const chats = sources
      .map((source) => {
        const checkpoint = this.ingestCheckpoints.get(source.id);
        return {
          telegramChatId: source.telegramChatId,
          displayTitle: source.displayTitle,
          enabled: source.enabled,
          ...(checkpoint?.lastReceivedAt ? { lastReceivedAt: checkpoint.lastReceivedAt } : {}),
          ...(checkpoint?.lastMessageAt ? { lastMessageAt: checkpoint.lastMessageAt } : {}),
        };
      })
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.displayTitle.localeCompare(b.displayTitle));
    const byId = new Map(sources.map((s) => [s.id, s]));
    const recentGaps = this.ingestGaps
      .filter((g) => byId.has(g.sourceId) && new Date(g.gapTo).getTime() >= options.gapsSince.getTime())
      .sort((a, b) => new Date(b.gapTo).getTime() - new Date(a.gapTo).getTime())
      .slice(0, options.gapLimit)
      .map((g) => {
        const source = byId.get(g.sourceId) as StoredSource;
        return {
          telegramChatId: source.telegramChatId,
          displayTitle: source.displayTitle,
          gapFrom: g.gapFrom,
          gapTo: g.gapTo,
          reason: g.reason,
          ...(g.skippedMessages !== undefined ? { skippedMessages: g.skippedMessages } : {}),
        };
      });
    return { chats, recentGaps };
  }

  async listIngestionHealth(): Promise<Array<{ connectionStatus: TelegramConnectionStatus; ingestStatus?: IngestStatus; ingestHeartbeatAt?: string }>> {
    return [...this.connections.values()].map((c) => ({
      connectionStatus: c.status,
      ...(c.ingestStatus ? { ingestStatus: c.ingestStatus } : {}),
      ...(c.ingestHeartbeatAt ? { ingestHeartbeatAt: c.ingestHeartbeatAt } : {}),
    }));
  }

  async saveIngestChannelPts(sourceId: string, channelPts: number | null): Promise<void> {
    if (channelPts === null) this.ingestChannelPts.delete(sourceId);
    else this.ingestChannelPts.set(sourceId, channelPts);
  }

  async tryAcquireIngestLock(workspaceId: string): Promise<(() => Promise<void>) | undefined> {
    if (this.ingestLocks.has(workspaceId)) return undefined;
    this.ingestLocks.add(workspaceId);
    let released = false;
    return async () => {
      if (!released) { released = true; this.ingestLocks.delete(workspaceId); }
    };
  }

  async setIngestStatus(workspaceId: string, status: IngestStatus, errorCode?: string): Promise<void> {
    const existing = this.connections.get(workspaceId);
    if (!existing) return;
    this.connections.set(workspaceId, {
      ...existing,
      ingestStatus: status,
      ingestHeartbeatAt: new Date().toISOString(),
      ingestErrorCode: errorCode,
    });
  }

  async recordIngestCheckpoint(sourceId: string, telegramMessageId: string, messageAt: string): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.ingestCheckpoints.get(sourceId);
    if (existing && BigInt(existing.lastMessageId) > BigInt(telegramMessageId)) {
      this.ingestCheckpoints.set(sourceId, { ...existing, lastReceivedAt: now });
      return;
    }
    this.ingestCheckpoints.set(sourceId, { lastMessageId: telegramMessageId, lastMessageAt: messageAt, lastReceivedAt: now });
  }

  async recordIngestGap(gap: { sourceId: string; gapFrom: string; gapTo: string; reason: IngestGapReason; skippedMessages?: number }): Promise<void> {
    this.ingestGaps.push({ ...gap });
  }

  /** Erases content of one stored message, its revisions and the evidence spans sourced from it. */
  private purgeFixtureMessage(state: FixtureState, deletedAtSource: boolean, nowIso: string): void {
    const { content: _content, media: _media, ...rest } = state.message;
    void _content; void _media;
    state.message = {
      ...rest,
      metadata: {},
      contentPurgedAt: state.message.contentPurgedAt ?? nowIso,
      ...(deletedAtSource ? { deletedAtSource: state.message.deletedAtSource ?? nowIso } : (state.message.deletedAtSource ? { deletedAtSource: state.message.deletedAtSource } : {})),
    };
    state.revisions = state.revisions.map(({ content: _c, ...revision }) => { void _c; return revision; });
    for (const entry of this.signals.values()) {
      if (entry.signal.sourceId !== state.source.id) continue;
      entry.revisions = entry.revisions.map((revision) =>
        revision.telegramMessageId === state.message.telegramMessageId
          ? { ...revision, structuredInterpretation: { ...revision.structuredInterpretation, evidence: { ...revision.structuredInterpretation.evidence, spans: [] } } }
          : revision);
    }
  }

  async applySourceDeletion(workspaceId: string, deletion: { sourceTelegramChatId?: string; telegramMessageIds: string[] }): Promise<DeletionResult> {
    const ids = new Set(deletion.telegramMessageIds);
    const nowIso = new Date().toISOString();
    let messagesPurged = 0;
    let signalsMarkedDeleted = 0;
    for (const state of this.messages.values()) {
      if (state.source.workspaceId !== workspaceId || !ids.has(state.message.telegramMessageId)) continue;
      const chatId = state.source.telegramChatId;
      const matchesChat = deletion.sourceTelegramChatId !== undefined
        ? chatId === deletion.sourceTelegramChatId
        : /^-\d+$/.test(chatId) && !chatId.startsWith('-100'); // basic-group sources only
      if (!matchesChat) continue;
      this.purgeFixtureMessage(state, true, nowIso);
      messagesPurged += 1;
      for (const entry of this.signals.values()) {
        if (entry.signal.sourceId === state.source.id && entry.signal.rootTelegramMessageId === state.message.telegramMessageId && entry.signal.lifecycleStatus !== 'SOURCE_DELETED') {
          entry.signal = { ...entry.signal, lifecycleStatus: 'SOURCE_DELETED', updatedAt: nowIso };
          signalsMarkedDeleted += 1;
        }
      }
    }
    return { messagesPurged, signalsMarkedDeleted };
  }

  async runRetention(options: { now: Date; retentionDays: number; dryRun?: boolean }): Promise<RetentionResult> {
    const cutoff = options.now.getTime() - options.retentionDays * 24 * 60 * 60 * 1000;
    const nowIso = options.now.toISOString();
    const expiredSignals = [...this.signals.entries()].filter(([, e]) => new Date(e.signal.updatedAt).getTime() < cutoff);
    const remaining = [...this.signals.values()].filter((e) => new Date(e.signal.updatedAt).getTime() >= cutoff);
    const referenced = (state: FixtureState) => remaining.some((e) =>
      e.signal.sourceId === state.source.id &&
      (e.signal.rootTelegramMessageId === state.message.telegramMessageId || e.revisions.some((r) => r.telegramMessageId === state.message.telegramMessageId)));
    const expiredMessages = [...this.messages.entries()].filter(([, st]) => new Date(st.message.receivedAt).getTime() < cutoff);
    const toDelete = expiredMessages.filter(([, st]) => !referenced(st));
    const toTombstone = expiredMessages.filter(([, st]) => referenced(st) && !st.message.contentPurgedAt);
    const expiredGaps = this.ingestGaps.filter((g) => new Date(g.gapTo).getTime() < cutoff);
    const result: RetentionResult = {
      signalsDeleted: expiredSignals.length,
      signalRevisionsDeleted: expiredSignals.reduce((n, [, e]) => n + e.revisions.length, 0),
      messagesDeleted: toDelete.length,
      messagesTombstoned: toTombstone.length,
      gapsDeleted: expiredGaps.length,
    };
    if (options.dryRun) return result;
    for (const [id] of expiredSignals) this.signals.delete(id);
    for (const [key] of toDelete) this.messages.delete(key);
    for (const [, state] of toTombstone) this.purgeFixtureMessage(state, false, nowIso);
    for (const gap of expiredGaps) this.ingestGaps.splice(this.ingestGaps.indexOf(gap), 1);
    return result;
  }

  /** Test helper: shifts stored timestamps into the past to exercise retention. */
  backdateForTests(days: number): void {
    const shift = (iso: string) => new Date(new Date(iso).getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    for (const state of this.messages.values()) state.message = { ...state.message, receivedAt: shift(state.message.receivedAt) };
    for (const entry of this.signals.values()) entry.signal = { ...entry.signal, updatedAt: shift(entry.signal.updatedAt) };
  }

  async health(): Promise<boolean> { return true; }
  async close(): Promise<void> { /* No resources to release. */ }
}
