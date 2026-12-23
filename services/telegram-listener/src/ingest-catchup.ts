/**
 * Milestone 5B, step 3b: bounded gap recovery (ADR-003 §5). Pure, deterministic logic only.
 *
 * After downtime the update source asks Telegram for the updates the account missed (MTProto update
 * state, `pts`). This module decides what of that may be kept:
 *   - only allowlisted chats (everything else is dropped before counting, as in live ingestion);
 *   - new messages at most 24 hours old;
 *   - at most 500 new messages per chat, the earliest first, so the recovered history is contiguous
 *     from where ingestion stopped;
 *   - deletions are always applied (privacy-protective, retention policy §3);
 *   - edits are applied unless they belong to a message this batch skipped, or are older than 24 hours.
 * Anything skipped becomes a gap record. It never fetches anything itself.
 *
 * It also tracks the live update sequence (`pts` / `pts_count`) so a missed live update is detected
 * and the stored position never moves past a hole.
 */
import type { Allowlist, RawTelegramUpdate } from './ingest-normalizer.js';
import type { AccountUpdateState, IngestGapReason } from './repository.js';

export const CATCHUP_MAX_AGE_MS = 24 * 60 * 60_000;
export const CATCHUP_MAX_PER_CHAT = 500;
/** Page caps on the Telegram calls themselves (requests, not messages). */
export const ACCOUNT_DIFFERENCE_MAX_SLICES = 10;
export const CHANNEL_DIFFERENCE_PAGE_LIMIT = 100;
export const CHANNEL_DIFFERENCE_MAX_PAGES = 5; // 5 x 100 = the 500-per-chat cap
/**
 * A channel that never posted while the listener ran has no stored position. Telegram then reports only
 * its current one, so recovery looks back this many updates from there. One page less than the cap above.
 */
export const NEW_CHANNEL_LOOKBACK = 400;
/** Server-side cap: a larger account backlog is answered with "too long" instead of data. */
export const ACCOUNT_PTS_TOTAL_LIMIT = 5_000;

export type { AccountUpdateState };

/** A position in an update sequence carried by a live update (account or one channel). */
export interface SequenceMark {
  scope: 'account' | 'channel';
  /** Marked chat ID, for channel scope only. */
  chatId?: string;
  pts: number;
  ptsCount: number;
  /** Unix seconds of the carried message, when there is one (advances the account `date`). */
  date?: number;
}

/** What a recovery pass could not fetch. `chatId` undefined means the whole account sequence. */
export interface LostRange {
  chatId?: string;
  reason: IngestGapReason;
}

export interface MissedUpdatesRequest {
  account: AccountUpdateState;
  /** Last known `pts` per allowlisted channel (marked chat ID). */
  channelPts: ReadonlyMap<string, number>;
  /** Marked chat IDs of allowlisted channels: the only channels a channel difference is requested for. */
  allowlistedChannelIds: ReadonlySet<string>;
  /** Allowlisted channels with a hole seen in live updates: checked even if Telegram does not flag them. */
  recheckChannelIds?: ReadonlySet<string>;
  /**
   * Allowlisted channels without a stored position, and since when (Unix seconds) their messages may be
   * kept: when listening stopped, or when the channel was enabled if that was later (C4: no backfill).
   */
  recoverSince?: ReadonlyMap<string, number>;
}

export interface MissedUpdatesResult {
  /** Missed updates in server order. Not yet filtered or bounded. */
  updates: RawTelegramUpdate[];
  account: AccountUpdateState;
  channelPts: Map<string, number>;
  lost: LostRange[];
  /** Telegram requests made, for logs. */
  requests: number;
}

export interface SkippedRange {
  chatId: string;
  reason: 'CATCHUP_TIME_LIMIT' | 'CATCHUP_COUNT_LIMIT';
  count: number;
  /** Unix seconds of the earliest and latest skipped message. */
  fromDate: number;
  toDate: number;
}

export interface BoundedCatchUp {
  keep: RawTelegramUpdate[];
  skipped: SkippedRange[];
  /** Kept new messages per chat, for logs. */
  keptMessages: number;
}

/**
 * Applies the 24 h / 500-per-chat bound to a batch of missed updates. Order is preserved.
 * Updates for non-allowlisted chats are removed here too (they would be dropped by the normalizer).
 */
export function boundCatchUp(
  updates: readonly RawTelegramUpdate[],
  options: { nowMs: number; allowlist: Allowlist; maxAgeMs?: number; maxPerChat?: number },
): BoundedCatchUp {
  const maxAgeMs = options.maxAgeMs ?? CATCHUP_MAX_AGE_MS;
  const maxPerChat = options.maxPerChat ?? CATCHUP_MAX_PER_CHAT;
  const cutoff = Math.floor((options.nowMs - maxAgeMs) / 1000);
  const keptPerChat = new Map<string, number>();
  const skippedIds = new Set<string>();
  const ranges = new Map<string, SkippedRange>();
  const keep: RawTelegramUpdate[] = [];
  let keptMessages = 0;

  const skip = (chatId: string, reason: SkippedRange['reason'], date: number): void => {
    const key = `${chatId}:${reason}`;
    const range = ranges.get(key);
    if (range) {
      range.count += 1;
      range.fromDate = Math.min(range.fromDate, date);
      range.toDate = Math.max(range.toDate, date);
    } else {
      ranges.set(key, { chatId, reason, count: 1, fromDate: date, toDate: date });
    }
  };

  for (const update of updates) {
    if (update.type === 'delete') {
      // Channel deletions for other chats are irrelevant; basic-group deletions carry no chat and are
      // matched against the workspace's own basic groups at storage time.
      if (update.chatId === undefined || options.allowlist.has(update.chatId)) keep.push(update);
      continue;
    }
    if (!options.allowlist.has(update.chatId)) continue;
    const id = `${update.chatId}:${update.messageId}`;
    if (update.type === 'edit') {
      const editedAt = update.editDate ?? update.date;
      if (skippedIds.has(id) || editedAt < cutoff) continue;
      keep.push(update);
      continue;
    }
    if (update.date < cutoff) {
      skippedIds.add(id);
      skip(update.chatId, 'CATCHUP_TIME_LIMIT', update.date);
      continue;
    }
    const kept = keptPerChat.get(update.chatId) ?? 0;
    if (kept >= maxPerChat) {
      skippedIds.add(id);
      skip(update.chatId, 'CATCHUP_COUNT_LIMIT', update.date);
      continue;
    }
    keptPerChat.set(update.chatId, kept + 1);
    keptMessages += 1;
    keep.push(update);
  }
  return { keep, skipped: [...ranges.values()], keptMessages };
}

/** Result of applying one live sequence mark to the tracked position. */
export type SequenceOutcome = 'advanced' | 'already-applied' | 'gap' | 'adopted';

/**
 * Tracks the account `pts` and per-channel `pts` from live updates (MTProto update rules):
 * `local + pts_count == pts` advances; `pts <= local` was already applied; anything else is a hole,
 * which freezes that sequence's position so the next recovery pass re-fetches from before the hole.
 */
export class SequenceTracker {
  private accountState?: AccountUpdateState;
  private readonly channels = new Map<string, number>();
  private readonly frozen = new Set<string>();
  private dirtyAccount = false;
  private readonly dirtyChannels = new Set<string>();

  get account(): AccountUpdateState | undefined {
    return this.accountState ? { ...this.accountState } : undefined;
  }

  channelPts(): Map<string, number> {
    return new Map(this.channels);
  }

  /** True after a hole was seen in any sequence since the last reset. */
  get hasGap(): boolean {
    return this.frozen.size > 0;
  }

  /** Marked chat IDs of channels whose live sequence has a hole. */
  frozenChannels(): string[] {
    return [...this.frozen].filter((key) => key.startsWith('channel:')).map((key) => key.slice('channel:'.length));
  }

  /** Replaces the whole position (after recovery or on first start). Clears holes. */
  reset(account: AccountUpdateState, channelPts: ReadonlyMap<string, number>): void {
    this.accountState = { ...account };
    this.channels.clear();
    for (const [chatId, pts] of channelPts) this.channels.set(chatId, pts);
    this.frozen.clear();
    this.dirtyAccount = true;
    for (const chatId of this.channels.keys()) this.dirtyChannels.add(chatId);
  }

  /** Drops everything (a different Telegram authorization). Nothing is reported dirty. */
  clear(): void {
    this.accountState = undefined;
    this.channels.clear();
    this.frozen.clear();
    this.dirtyAccount = false;
    this.dirtyChannels.clear();
  }

  /** Forgets a channel position (e.g. it is too old to recover); it is re-adopted from live updates. */
  forgetChannel(chatId: string): void {
    if (this.channels.delete(chatId)) this.dirtyChannels.add(chatId);
  }

  apply(mark: SequenceMark, isAllowlisted: (chatId: string) => boolean): SequenceOutcome {
    if (mark.scope === 'account') {
      if (!this.accountState) return 'already-applied'; // not tracking (no position yet)
      const outcome = this.step('account', this.accountState.pts, mark);
      if (outcome === 'advanced') {
        this.accountState.pts = mark.pts;
        if (mark.date && mark.date > this.accountState.date) this.accountState.date = mark.date;
        this.dirtyAccount = true;
      }
      return outcome;
    }
    const chatId = mark.chatId;
    if (!chatId || !isAllowlisted(chatId)) return 'already-applied'; // only allowlisted channels are tracked
    const local = this.channels.get(chatId);
    if (local === undefined) {
      this.channels.set(chatId, mark.pts);
      this.dirtyChannels.add(chatId);
      return 'adopted';
    }
    const outcome = this.step(`channel:${chatId}`, local, mark);
    if (outcome === 'advanced') {
      this.channels.set(chatId, mark.pts);
      this.dirtyChannels.add(chatId);
    }
    return outcome;
  }

  private step(key: string, local: number, mark: SequenceMark): SequenceOutcome {
    if (this.frozen.has(key)) return mark.pts <= local ? 'already-applied' : 'gap';
    if (mark.pts <= local) return 'already-applied';
    if (local + mark.ptsCount === mark.pts) return 'advanced';
    this.frozen.add(key);
    return 'gap';
  }

  /** Returns what changed since the last call (for persistence) and clears the dirty flags. */
  takeDirty(): { account?: AccountUpdateState; channels: Array<{ chatId: string; pts: number | null }> } {
    const account = this.dirtyAccount && this.accountState ? { ...this.accountState } : undefined;
    const channels = [...this.dirtyChannels].map((chatId) => ({ chatId, pts: this.channels.get(chatId) ?? null }));
    this.dirtyAccount = false;
    this.dirtyChannels.clear();
    return { ...(account ? { account } : {}), channels };
  }
}
