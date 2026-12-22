/**
 * Milestone 5B, steps 3, 3b and 4: ingestion worker orchestration (ADR-003).
 *
 * One IngestionWorker per host serves every CONNECTED workspace. Each workspace gets its own update
 * source (a long-lived Telegram connection), an advisory lock so only one worker owns it, an
 * allowlist refreshed on every tick, sequential update processing, checkpoints and a heartbeat.
 *
 * LISTEN-ONLY: this file must never reference read-receipt, status, typing, send or history APIs.
 * tests/ingest-worker.test.ts enforces that.
 *
 * Step 3b, bounded gap recovery (ADR-003 §5):
 *   - first start of an account: its current update position is stored, nothing is fetched (C4);
 *   - after a restart or reconnect: missed updates are fetched from the stored position and bounded to
 *     24 h / 500 messages per chat (ingest-catchup.ts); anything skipped is recorded as a gap;
 *   - downtime over 24 h: nothing is fetched, the whole period is recorded as a CATCHUP_TIME_LIMIT gap;
 *   - a hole in the live sequence triggers the same bounded recovery, at most once per minute;
 *   - live updates that arrive during recovery are held and processed after it, in order.
 *
 * Step 4: deletions are applied immediately (purge + SOURCE_DELETED), and the 90-day retention job
 * runs once at start-up and then every 24 hours (retention policy §4).
 */
import type { TelegramSessionCrypto } from './crypto-session.js';
import { extractTelegramErrorCode } from '../../api/src/telegram-errors.js';
import { Allowlist, DropCounters, normalizeTelegramUpdate, type RawTelegramUpdate } from './ingest-normalizer.js';
import { CATCHUP_MAX_AGE_MS, SequenceTracker, boundCatchUp, type SequenceMark } from './ingest-catchup.js';
import {
  RETENTION_DAYS,
  type AccountUpdateState,
  type IngestGapReason,
  type IngestStatus,
  type IngestTarget,
  type ObservatoryRepository,
  type StoredSource,
} from './repository.js';
import { DEFAULT_ENTRY_STYLE, type StoredSignal } from '../../../packages/contracts/src/signal.js';
import type { EntryDecider } from '../../market-data/src/entry-decider.js';
import type { ITelegramUpdateSource } from './telegram-update-source.js';

/** Telegram codes meaning the session itself is no longer usable: stop, do not retry. */
const FATAL_SESSION_CODES = new Set(['AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN']);

export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Downtime longer than this (since the last heartbeat) is recorded as a gap when it cannot be recovered. */
export const GAP_THRESHOLD_MS = 2 * 60_000;
/** The retention job runs at start-up and then at most once per this interval. */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
/** A live-sequence hole triggers recovery at most once per this interval. */
export const RESYNC_MIN_INTERVAL_MS = 60_000;

/** The backoff only starts over once a connection has stayed up this long, so a flapping network is not hammered. */
export const STABLE_CONNECTION_MS = 60_000;

export type WorkerLogFields = Record<string, string | number | boolean>;

export interface IngestionWorkerOptions {
  repository: ObservatoryRepository;
  sessionCrypto: TelegramSessionCrypto;
  createUpdateSource: () => ITelegramUpdateSource;
  /** Decides LIMIT or MARKET for price-only signals from a live price. Absent: they stay undecided. */
  entryDecider?: EntryDecider;
  /** Injectable clock and randomness for deterministic tests. */
  now?: () => number;
  random?: () => number;
  /** Structured, content-free logging (event name plus counts, IDs and error codes only). */
  log?: (event: string, fields?: WorkerLogFields) => void;
}

export interface WorkspaceIngestStats {
  received: number;
  stored: number;
  duplicates: number;
  rejectedAtStore: number;
  deletesApplied: number;
  messagesPurgedByDeletion: number;
  signalsMarkedDeleted: number;
  failures: number;
  catchUps: number;
  catchUpRecovered: number;
  catchUpSkipped: number;
  sequenceGaps: number;
  drops: ReturnType<DropCounters['snapshot']>;
}

type QueuedEvent = { update: RawTelegramUpdate } | { mark: SequenceMark };
type ResolvedOptions = Required<Omit<IngestionWorkerOptions, 'log' | 'entryDecider'>> & { entryDecider?: EntryDecider; log: NonNullable<IngestionWorkerOptions['log']> };

/** Ingestion for one workspace's Telegram account. */
class WorkspaceIngestor {
  status: IngestStatus = 'STARTING';
  errorCode?: string;
  private source?: ITelegramUpdateSource;
  private releaseLock?: () => Promise<void>;
  private allowlist = new Allowlist([]);
  private sources: StoredSource[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly deciding = new Set<Promise<void>>();
  private attempt = 0;
  private retryAt = 0;
  private connectedAt = 0;
  private readonly drops = new DropCounters();
  private readonly tracker = new SequenceTracker();
  /** While true, live events are held (recovery in progress). */
  private holding = false;
  private held: QueuedEvent[] = [];
  private lastResyncAt = 0;
  /** When the worker last knew this account was being listened to (heartbeat, then each tick). */
  private lastAliveAt?: number;
  readonly stats = {
    received: 0, stored: 0, duplicates: 0, rejectedAtStore: 0, deletesApplied: 0, messagesPurgedByDeletion: 0, signalsMarkedDeleted: 0, failures: 0,
    catchUps: 0, catchUpRecovered: 0, catchUpSkipped: 0, sequenceGaps: 0,
  };

  constructor(
    readonly workspaceId: string,
    private sessionEncrypted: string,
    lastHeartbeatAt: string | undefined,
    private storedState: AccountUpdateState | undefined,
    private readonly opts: ResolvedOptions,
  ) {
    if (lastHeartbeatAt) this.lastAliveAt = new Date(lastHeartbeatAt).getTime();
  }

  get session(): string {
    return this.sessionEncrypted;
  }

  snapshot(): WorkspaceIngestStats {
    return { ...this.stats, drops: this.drops.snapshot() };
  }

  /** Acquire the lock, connect (and recover). Returns false if another worker owns the workspace. */
  async begin(): Promise<boolean> {
    const release = this.opts.repository.tryAcquireIngestLock ? await this.opts.repository.tryAcquireIngestLock(this.workspaceId) : async () => {};
    if (!release) {
      this.opts.log('ingest.lock_held_elsewhere', { workspaceId: this.workspaceId });
      return false;
    }
    this.releaseLock = release;
    await this.refreshAllowlist();
    await this.connect();
    return true;
  }

  async refreshAllowlist(): Promise<void> {
    this.sources = (await this.opts.repository.listSources?.(10_000, this.workspaceId)) ?? [];
    this.allowlist = new Allowlist(this.sources);
  }

  private enabledSources(): StoredSource[] {
    return this.sources.filter((s) => s.enabled);
  }

  private sourceIdForChat(chatId: string): string | undefined {
    return this.sources.find((s) => s.telegramChatId.trim() === chatId)?.id;
  }

  /** Records one gap per enabled chat (or for one chat) over [fromMs, toMs]. */
  private async recordGaps(reason: IngestGapReason, fromMs: number, toMs: number, chatId?: string, skippedMessages?: number): Promise<number> {
    if (!this.opts.repository.recordIngestGap) return 0;
    const targets = chatId ? this.enabledSources().filter((s) => s.telegramChatId.trim() === chatId) : this.enabledSources();
    for (const source of targets) {
      await this.opts.repository.recordIngestGap({
        sourceId: source.id,
        gapFrom: new Date(Math.min(fromMs, toMs)).toISOString(),
        gapTo: new Date(toMs).toISOString(),
        reason,
        ...(skippedMessages !== undefined ? { skippedMessages } : {}),
      });
    }
    return targets.length;
  }

  /** Downtime that cannot be recovered (no stored position): logged honestly as a gap. No gap on a first run (C4). */
  private async recordDowntimeGap(): Promise<void> {
    if (this.lastAliveAt === undefined) return;
    const to = this.opts.now();
    if (!(to - this.lastAliveAt > GAP_THRESHOLD_MS)) return;
    const chats = await this.recordGaps('WORKER_STOPPED', this.lastAliveAt, to);
    this.opts.log('ingest.downtime_gap_recorded', { workspaceId: this.workspaceId, chats });
  }

  private async connect(): Promise<void> {
    this.status = 'STARTING';
    await this.setStatus('STARTING');
    let sessionString: string;
    try {
      sessionString = this.opts.sessionCrypto.decrypt(this.sessionEncrypted, this.workspaceId);
    } catch {
      // Undecryptable session (e.g. key changed): fatal until the account is reconnected.
      await this.fail('SESSION_UNDECRYPTABLE', true);
      return;
    }
    const source = this.opts.createUpdateSource();
    this.source = source;
    this.holding = true; // hold live updates until recovery has run
    try {
      await source.start(sessionString, {
        onUpdate: (update) => this.receive({ update }),
        onSequence: (mark) => this.receive({ mark }),
        onError: (error) => { if (this.source === source) void this.handleSourceError(error); },
        onNotice: (code) => this.opts.log('ingest.source_notice', { workspaceId: this.workspaceId, code }),
      });
      await this.recover('start');
      if (this.source !== source) return; // failed during recovery
      this.connectedAt = this.opts.now();
      this.status = 'RUNNING';
      this.errorCode = undefined;
      this.lastAliveAt = this.opts.now();
      await this.setStatus('RUNNING');
      this.opts.log('ingest.connected', { workspaceId: this.workspaceId, allowlistedChats: this.allowlist.size });
    } catch (error) {
      this.releaseHeld();
      if (this.source !== source) return; // already handled through onError
      await this.handleSourceError(error);
    }
  }

  /**
   * Bounded gap recovery (ADR-003 §5). Runs with live updates held; releases them afterwards.
   * Throws on Telegram errors so the caller applies backoff (the stored position is not advanced).
   */
  private async recover(trigger: 'start' | 'resync'): Promise<void> {
    const source = this.source;
    this.holding = true;
    try {
      if (!source) return;
      if (!source.fetchMissedUpdates || !source.getUpdateState) {
        // A source without recovery support: record downtime only.
        if (trigger === 'start') await this.recordDowntimeGap();
        return;
      }
      this.status = 'CATCHING_UP';
      await this.setStatus('CATCHING_UP');
      await this.drain();
      const now = this.opts.now();
      const storedChannels = await this.loadChannelPts();
      const base = this.tracker.account ?? this.storedState;
      this.stats.catchUps += 1;
      this.lastResyncAt = now;

      if (!base) {
        // First start for this account (or no saved position yet): no backfill (C4).
        if (trigger === 'start') await this.recordDowntimeGap();
        this.tracker.reset(await source.getUpdateState(), storedChannels);
        this.opts.log('ingest.catchup_initialised', { workspaceId: this.workspaceId });
      } else if (trigger === 'start' && this.lastAliveAt !== undefined && now - this.lastAliveAt > CATCHUP_MAX_AGE_MS) {
        // Down for more than 24 h: everything recoverable would be older than the bound. Skip it.
        const chats = await this.recordGaps('CATCHUP_TIME_LIMIT', this.lastAliveAt, now);
        this.tracker.reset(await source.getUpdateState(), new Map());
        for (const chatId of storedChannels.keys()) this.markChannelCleared(chatId);
        this.opts.log('ingest.catchup_skipped_too_old', { workspaceId: this.workspaceId, chats });
      } else {
        const allowlistedChannelIds = new Set(this.enabledSources().map((s) => s.telegramChatId.trim()).filter((id) => id.startsWith('-100')));
        const recheck = trigger === 'resync' ? new Set(this.tracker.frozenChannels()) : undefined;
        const result = await source.fetchMissedUpdates({
          account: base,
          channelPts: storedChannels,
          allowlistedChannelIds,
          ...(recheck ? { recheckChannelIds: recheck } : {}),
        });
        const bounded = boundCatchUp(result.updates, { nowMs: now, allowlist: this.allowlist });
        for (const update of bounded.keep) this.enqueue({ update });

        const fromMs = (this.lastAliveAt ?? base.date * 1000);
        let skipped = 0;
        for (const range of bounded.skipped) {
          skipped += range.count;
          await this.recordGaps(range.reason, range.fromDate * 1000, range.toDate * 1000, range.chatId, range.count);
        }
        for (const lost of result.lost) await this.recordGaps(lost.reason, fromMs, now, lost.chatId);
        this.stats.catchUpRecovered += bounded.keptMessages;
        this.stats.catchUpSkipped += skipped;

        this.tracker.reset(result.account, result.channelPts);
        for (const chatId of storedChannels.keys()) if (!result.channelPts.has(chatId)) this.markChannelCleared(chatId);
        this.opts.log('ingest.catchup_completed', {
          workspaceId: this.workspaceId, trigger, requests: result.requests, fetched: result.updates.length,
          recovered: bounded.keptMessages, skipped, lostRanges: result.lost.length,
        });
      }
      this.storedState = undefined; // the tracker is authoritative from here on
      await this.drain();
      await this.persistState();
    } finally {
      this.releaseHeld();
    }
  }

  private pendingClears = new Set<string>();

  private markChannelCleared(chatId: string): void {
    this.pendingClears.add(chatId);
  }

  /** Stored channel pts, keyed by marked chat ID, for enabled sources only. */
  private async loadChannelPts(): Promise<Map<string, number>> {
    const rows = (await this.opts.repository.listIngestChannelPts?.(this.workspaceId)) ?? [];
    const byId = new Map(this.enabledSources().map((s) => [s.id, s.telegramChatId.trim()]));
    const result = new Map<string, number>();
    for (const row of rows) {
      const chatId = byId.get(row.sourceId);
      if (chatId) result.set(chatId, row.channelPts);
    }
    return result;
  }

  /** Saves the update position reached by processed updates. Content-free. */
  private async persistState(): Promise<void> {
    const dirty = this.tracker.takeDirty();
    try {
      if (dirty.account) await this.opts.repository.saveIngestUpdateState?.(this.workspaceId, dirty.account);
      const channels = new Map(dirty.channels.map((c) => [c.chatId, c.pts]));
      for (const chatId of this.pendingClears) if (!channels.has(chatId)) channels.set(chatId, null);
      this.pendingClears.clear();
      for (const [chatId, pts] of channels) {
        const sourceId = this.sourceIdForChat(chatId);
        if (sourceId) await this.opts.repository.saveIngestChannelPts?.(sourceId, pts);
      }
    } catch (error) {
      this.opts.log('ingest.state_write_failed', { workspaceId: this.workspaceId, code: (error as { code?: string })?.code ?? 'unknown' });
    }
  }

  private releaseHeld(): void {
    const held = this.held;
    this.held = [];
    this.holding = false;
    for (const event of held) this.enqueue(event);
  }

  private async handleSourceError(error: unknown): Promise<void> {
    const code = extractTelegramErrorCode(error) ?? (error instanceof Error ? error.name : 'UNKNOWN_ERROR');
    // Leave RUNNING before the first await, so a tick meanwhile cannot treat this source as healthy.
    this.status = 'BACKOFF';
    this.errorCode = code;
    this.retryAt = Number.POSITIVE_INFINITY;
    await this.stopSource();
    if (FATAL_SESSION_CODES.has(code)) {
      await this.fail(code, true);
      return;
    }
    const floodSeconds = /^FLOOD_WAIT_(\d+)$/.exec(code)?.[1];
    const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.attempt);
    const jittered = Math.round(exponential * (0.5 + this.opts.random() * 0.5));
    const delay = Math.max(jittered, floodSeconds ? Number(floodSeconds) * 1000 : 0);
    this.attempt += 1;
    this.retryAt = this.opts.now() + delay;
    await this.setStatus('BACKOFF', code);
    this.opts.log('ingest.backoff', { workspaceId: this.workspaceId, code, delayMs: delay, attempt: this.attempt });
  }

  private async fail(code: string, fatal: boolean): Promise<void> {
    await this.stopSource();
    this.status = 'ERROR';
    this.errorCode = code;
    await this.setStatus('ERROR', code);
    this.opts.log('ingest.error', { workspaceId: this.workspaceId, code, fatal });
  }

  /** Called on every worker tick. */
  async tick(): Promise<void> {
    if (this.status === 'BACKOFF' && this.opts.now() >= this.retryAt) {
      await this.connect();
      return;
    }
    if (this.status === 'RUNNING' && this.source && !this.source.isConnected()) {
      await this.handleSourceError(new Error('CONNECTION_LOST'));
      return;
    }
    if (this.status === 'RUNNING') {
      const source = this.source;
      if (this.opts.now() - this.connectedAt >= STABLE_CONNECTION_MS) this.attempt = 0;
      await this.refreshAllowlist();
      await this.persistState();
      if (this.source !== source) return; // the connection failed meanwhile: handleSourceError owns the status
      this.lastAliveAt = this.opts.now();
      if (this.tracker.hasGap && this.opts.now() - this.lastResyncAt >= RESYNC_MIN_INTERVAL_MS) {
        try {
          await this.recover('resync');
          if (this.source !== source) return;
          this.status = 'RUNNING';
        } catch (error) {
          if (this.source === source) await this.handleSourceError(error);
          return;
        }
      }
    }
    await this.setStatus(this.status, this.errorCode); // heartbeat
  }

  /** The stored session changed (account reconnected): restart with the new one and its own position. */
  async replaceSession(sessionEncrypted: string, updateState: AccountUpdateState | undefined): Promise<void> {
    this.sessionEncrypted = sessionEncrypted;
    this.storedState = updateState;
    this.tracker.clear();
    this.lastAliveAt = undefined; // a new authorization: no backfill (C4)
    this.attempt = 0;
    await this.stopSource();
    await this.connect();
  }

  private receive(event: QueuedEvent): void {
    if (this.holding) this.held.push(event);
    else this.enqueue(event);
  }

  private enqueue(event: QueuedEvent): void {
    // Sequential per workspace so an edit is never stored before its original message, and the
    // update position only advances after the update before it was processed.
    this.queue = this.queue.then(() => ('update' in event ? this.process(event.update) : this.applySequence(event.mark))).catch(() => {});
  }

  private async applySequence(mark: SequenceMark): Promise<void> {
    const outcome = this.tracker.apply(mark, (chatId) => this.allowlist.has(chatId));
    if (outcome === 'gap') this.stats.sequenceGaps += 1;
  }

  private async process(update: RawTelegramUpdate): Promise<void> {
    this.stats.received += 1;
    const result = normalizeTelegramUpdate(update, this.allowlist);
    this.drops.record(result);
    if (result.action === 'drop') return;
    try {
      if (result.action === 'delete') {
        // Retention policy §3: purge immediately; signals rooted on deleted messages become SOURCE_DELETED.
        const applied = await this.opts.repository.applySourceDeletion?.(this.workspaceId, result.event);
        this.stats.deletesApplied += 1;
        this.stats.messagesPurgedByDeletion += applied?.messagesPurged ?? 0;
        this.stats.signalsMarkedDeleted += applied?.signalsMarkedDeleted ?? 0;
        return;
      }
      const stored = await this.opts.repository.ingest(result.event, this.workspaceId);
      if (!stored) {
        this.stats.rejectedAtStore += 1; // source disabled between allowlist refresh and storage
        return;
      }
      if (stored.operation === 'duplicate') this.stats.duplicates += 1;
      else this.stats.stored += 1;
      if (stored.operation !== 'duplicate' && stored.signal) this.decideEntry(stored.signal, stored.message.messageAt);
      await this.opts.repository.recordIngestCheckpoint?.(stored.message.sourceId, result.event.telegramMessageId, result.event.messageAt);
    } catch (error) {
      this.stats.failures += 1;
      this.opts.log('ingest.store_failed', { workspaceId: this.workspaceId, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') });
    }
  }

  /** Runs beside the queue: a slow price must never delay storing the next message. */
  private decideEntry(signal: StoredSignal, messageAt: string): void {
    const { entryDecider, repository } = this.opts;
    const { direction, instrument, entrySpecification: entry } = signal;
    if (!entryDecider || !repository.saveEntryDecision || signal.lastActionType !== 'ENTRY') return;
    if (entry.type !== 'AT_PRICE' || !entry.price || entry.decision || !direction) return;
    const style = this.sources.find((s) => s.id === signal.sourceId)?.entryStyle ?? DEFAULT_ENTRY_STYLE;
    const price = entry.price;
    const work = (async () => {
      try {
        const decision = await entryDecider.decide({ instrument, direction, entry, style, messageAt });
        if (!decision) return;
        const saved = await repository.saveEntryDecision!(this.workspaceId, signal.id, { direction, price }, decision);
        this.opts.log('entry.decided', { workspaceId: this.workspaceId, outcome: decision.reason ?? decision.orderType, saved });
      } catch (error) {
        this.opts.log('entry.decision_failed', { workspaceId: this.workspaceId, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') });
      }
    })();
    this.deciding.add(work);
    void work.finally(() => this.deciding.delete(work));
  }

  /** Waits for price decisions still in progress (each is bounded by the price feed's timeout). */
  async settleDecisions(): Promise<void> {
    await Promise.all(this.deciding);
  }

  /** Waits until all queued updates have been processed (used by tests and shutdown). */
  async drain(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.queue;
      await current;
    } while (current !== this.queue);
  }

  private async setStatus(status: IngestStatus, errorCode?: string): Promise<void> {
    try {
      await this.opts.repository.setIngestStatus?.(this.workspaceId, status, errorCode);
    } catch (error) {
      this.opts.log('ingest.status_write_failed', { workspaceId: this.workspaceId, code: (error as { code?: string })?.code ?? 'unknown' });
    }
  }

  private async stopSource(): Promise<void> {
    const source = this.source;
    this.source = undefined;
    if (source) await source.stop().catch(() => {});
  }

  async shutdown(finalStatus: IngestStatus | undefined): Promise<void> {
    await this.stopSource();
    this.releaseHeld();
    await this.drain();
    await this.settleDecisions();
    if (finalStatus) await this.persistState(); // after disconnect the row is gone: nothing to save
    if (finalStatus) await this.setStatus(finalStatus, finalStatus === 'ERROR' ? this.errorCode : undefined);
    if (this.releaseLock) {
      await this.releaseLock().catch(() => {});
      this.releaseLock = undefined;
    }
  }
}

export class IngestionWorker {
  private readonly ingestors = new Map<string, WorkspaceIngestor>();
  private lastRetentionAt?: number;
  private readonly opts: ResolvedOptions;

  constructor(options: IngestionWorkerOptions) {
    this.opts = {
      repository: options.repository,
      sessionCrypto: options.sessionCrypto,
      createUpdateSource: options.createUpdateSource,
      entryDecider: options.entryDecider,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      log: options.log ?? (() => {}),
    };
  }

  /**
   * Reconciles running ingestors with the database: starts newly CONNECTED accounts, stops
   * disconnected ones, restarts on a changed session, then ticks each (retry, allowlist, heartbeat).
   */
  async reconcile(): Promise<void> {
    await this.maybeRunRetention();
    const targets: IngestTarget[] = (await this.opts.repository.listIngestTargets?.()) ?? [];
    const wanted = new Map(targets.map((t) => [t.workspaceId, t]));

    for (const [workspaceId, ingestor] of this.ingestors) {
      if (!wanted.has(workspaceId)) {
        // Disconnected in the dashboard: the connection row is gone, so no final status write.
        await ingestor.shutdown(undefined);
        this.ingestors.delete(workspaceId);
        this.opts.log('ingest.stopped_disconnected', { workspaceId });
      }
    }

    for (const target of targets) {
      const existing = this.ingestors.get(target.workspaceId);
      if (!existing) {
        const ingestor = new WorkspaceIngestor(target.workspaceId, target.sessionEncrypted, target.ingestHeartbeatAt, target.updateState, this.opts);
        if (await ingestor.begin()) this.ingestors.set(target.workspaceId, ingestor);
        continue;
      }
      if (existing.session !== target.sessionEncrypted) {
        await existing.replaceSession(target.sessionEncrypted, target.updateState);
        continue;
      }
      await existing.tick();
    }
  }

  /** Retention policy §4: daily purge of data older than 90 days. Logs counts only. */
  private async maybeRunRetention(): Promise<void> {
    if (!this.opts.repository.runRetention) return;
    const now = this.opts.now();
    if (this.lastRetentionAt !== undefined && now - this.lastRetentionAt < RETENTION_INTERVAL_MS) return;
    this.lastRetentionAt = now;
    try {
      const result = await this.opts.repository.runRetention({ now: new Date(now), retentionDays: RETENTION_DAYS });
      this.opts.log('retention.completed', { ...result });
    } catch (error) {
      this.opts.log('retention.failed', { code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') });
    }
  }

  status(workspaceId: string): { status: IngestStatus; errorCode?: string; stats: WorkspaceIngestStats } | undefined {
    const ingestor = this.ingestors.get(workspaceId);
    return ingestor ? { status: ingestor.status, ...(ingestor.errorCode ? { errorCode: ingestor.errorCode } : {}), stats: ingestor.snapshot() } : undefined;
  }

  async drain(): Promise<void> {
    await Promise.all([...this.ingestors.values()].map(async (i) => { await i.drain(); await i.settleDecisions(); }));
  }

  /** Graceful stop: disconnect, finish queued updates, mark STOPPED, release locks. */
  async stop(): Promise<void> {
    for (const [workspaceId, ingestor] of this.ingestors) {
      await ingestor.shutdown(ingestor.status === 'ERROR' ? 'ERROR' : 'STOPPED');
      this.ingestors.delete(workspaceId);
    }
  }
}
