/**
 * Milestone 5B, step 3: ingestion worker orchestration (ADR-003).
 *
 * One IngestionWorker per host serves every CONNECTED workspace. Each workspace gets its own update
 * source (a long-lived Telegram connection), an advisory lock so only one worker owns it, an
 * allowlist refreshed on every tick, sequential update processing, checkpoints and a heartbeat.
 *
 * LISTEN-ONLY: this file must never reference read-receipt, status, typing, send or history APIs.
 * tests/ingest-worker.test.ts enforces that.
 *
 * Step 4: deletions are applied immediately (purge + SOURCE_DELETED), and the 90-day retention job
 * runs once at start-up and then every 24 hours (retention policy §4).
 *
 * Not yet: bounded gap catch-up (24 h / 500 per chat) is step 3b; downtime is recorded as a
 * WORKER_STOPPED gap.
 */
import type { TelegramSessionCrypto } from './crypto-session.js';
import { extractTelegramErrorCode } from '../../api/src/telegram-errors.js';
import { Allowlist, DropCounters, normalizeTelegramUpdate, type RawTelegramUpdate } from './ingest-normalizer.js';
import { RETENTION_DAYS, type IngestStatus, type IngestTarget, type ObservatoryRepository } from './repository.js';
import type { ITelegramUpdateSource } from './telegram-update-source.js';

/** Telegram codes meaning the session itself is no longer usable: stop, do not retry. */
const FATAL_SESSION_CODES = new Set(['AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN']);

export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Downtime longer than this (since the last heartbeat) is recorded as a gap. */
export const GAP_THRESHOLD_MS = 2 * 60_000;
/** The retention job runs at start-up and then at most once per this interval. */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;

export type WorkerLogFields = Record<string, string | number | boolean>;

export interface IngestionWorkerOptions {
  repository: ObservatoryRepository;
  sessionCrypto: TelegramSessionCrypto;
  createUpdateSource: () => ITelegramUpdateSource;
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
  drops: ReturnType<DropCounters['snapshot']>;
}

/** Ingestion for one workspace's Telegram account. */
class WorkspaceIngestor {
  status: IngestStatus = 'STARTING';
  errorCode?: string;
  private source?: ITelegramUpdateSource;
  private releaseLock?: () => Promise<void>;
  private allowlist = new Allowlist([]);
  private queue: Promise<void> = Promise.resolve();
  private attempt = 0;
  private retryAt = 0;
  private readonly drops = new DropCounters();
  readonly stats = { received: 0, stored: 0, duplicates: 0, rejectedAtStore: 0, deletesApplied: 0, messagesPurgedByDeletion: 0, signalsMarkedDeleted: 0, failures: 0 };

  constructor(
    readonly workspaceId: string,
    private sessionEncrypted: string,
    private readonly lastHeartbeatAt: string | undefined,
    private readonly opts: Required<Omit<IngestionWorkerOptions, 'log'>> & { log: NonNullable<IngestionWorkerOptions['log']> },
  ) {}

  get session(): string {
    return this.sessionEncrypted;
  }

  snapshot(): WorkspaceIngestStats {
    return { ...this.stats, drops: this.drops.snapshot() };
  }

  /** Acquire the lock, record downtime, connect. Returns false if another worker owns the workspace. */
  async begin(): Promise<boolean> {
    const release = this.opts.repository.tryAcquireIngestLock ? await this.opts.repository.tryAcquireIngestLock(this.workspaceId) : async () => {};
    if (!release) {
      this.opts.log('ingest.lock_held_elsewhere', { workspaceId: this.workspaceId });
      return false;
    }
    this.releaseLock = release;
    await this.refreshAllowlist();
    await this.recordDowntimeGap();
    await this.connect();
    return true;
  }

  async refreshAllowlist(): Promise<void> {
    const sources = (await this.opts.repository.listSources?.(10_000, this.workspaceId)) ?? [];
    this.allowlist = new Allowlist(sources);
  }

  /**
   * Bounded catch-up is not implemented in this step (step 3b), so any downtime since the last
   * heartbeat is recorded honestly as a possible gap for each allowlisted chat. First run: no gap (no backfill, C4).
   */
  private async recordDowntimeGap(): Promise<void> {
    if (!this.lastHeartbeatAt || !this.opts.repository.recordIngestGap) return;
    const from = new Date(this.lastHeartbeatAt).getTime();
    const to = this.opts.now();
    if (!(to - from > GAP_THRESHOLD_MS)) return;
    const sources = (await this.opts.repository.listSources?.(10_000, this.workspaceId)) ?? [];
    for (const source of sources.filter((s) => s.enabled)) {
      await this.opts.repository.recordIngestGap({
        sourceId: source.id,
        gapFrom: new Date(from).toISOString(),
        gapTo: new Date(to).toISOString(),
        reason: 'WORKER_STOPPED',
      });
    }
    this.opts.log('ingest.downtime_gap_recorded', { workspaceId: this.workspaceId, chats: sources.filter((s) => s.enabled).length });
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
    try {
      await source.start(sessionString, {
        onUpdate: (update) => this.enqueue(update),
        onError: (error) => { void this.handleSourceError(error); },
      });
      this.attempt = 0;
      this.status = 'RUNNING';
      this.errorCode = undefined;
      await this.setStatus('RUNNING');
      this.opts.log('ingest.connected', { workspaceId: this.workspaceId, allowlistedChats: this.allowlist.size });
    } catch (error) {
      await this.handleSourceError(error);
    }
  }

  private async handleSourceError(error: unknown): Promise<void> {
    const code = extractTelegramErrorCode(error) ?? (error instanceof Error ? error.name : 'UNKNOWN_ERROR');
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
    this.status = 'BACKOFF';
    this.errorCode = code;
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
    if (this.status === 'RUNNING') await this.refreshAllowlist();
    await this.setStatus(this.status, this.errorCode); // heartbeat
  }

  /** The stored session changed (account reconnected): restart with the new one. */
  async replaceSession(sessionEncrypted: string): Promise<void> {
    this.sessionEncrypted = sessionEncrypted;
    this.attempt = 0;
    await this.stopSource();
    await this.connect();
  }

  private enqueue(update: RawTelegramUpdate): void {
    // Sequential per workspace so an edit is never stored before its original message.
    this.queue = this.queue.then(() => this.process(update)).catch(() => {});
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
      await this.opts.repository.recordIngestCheckpoint?.(stored.message.sourceId, result.event.telegramMessageId, result.event.messageAt);
    } catch (error) {
      this.stats.failures += 1;
      this.opts.log('ingest.store_failed', { workspaceId: this.workspaceId, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') });
    }
  }

  /** Waits until all queued updates have been processed (used by tests and shutdown). */
  async drain(): Promise<void> {
    await this.queue;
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
    await this.drain();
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
  private readonly opts: Required<Omit<IngestionWorkerOptions, 'log'>> & { log: NonNullable<IngestionWorkerOptions['log']> };

  constructor(options: IngestionWorkerOptions) {
    this.opts = {
      repository: options.repository,
      sessionCrypto: options.sessionCrypto,
      createUpdateSource: options.createUpdateSource,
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
        const ingestor = new WorkspaceIngestor(target.workspaceId, target.sessionEncrypted, target.ingestHeartbeatAt, this.opts);
        if (await ingestor.begin()) this.ingestors.set(target.workspaceId, ingestor);
        continue;
      }
      if (existing.session !== target.sessionEncrypted) {
        await existing.replaceSession(target.sessionEncrypted);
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
    await Promise.all([...this.ingestors.values()].map((i) => i.drain()));
  }

  /** Graceful stop: disconnect, finish queued updates, mark STOPPED, release locks. */
  async stop(): Promise<void> {
    for (const [workspaceId, ingestor] of this.ingestors) {
      await ingestor.shutdown(ingestor.status === 'ERROR' ? 'ERROR' : 'STOPPED');
      this.ingestors.delete(workspaceId);
    }
  }
}
