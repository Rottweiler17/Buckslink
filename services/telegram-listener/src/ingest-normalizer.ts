/**
 * Milestone 5B, step 2: pure normalization and allowlist filtering of Telegram updates.
 *
 * - No I/O, no Telegram client, no database. The worker (step 3) maps GramJS objects to
 *   RawTelegramUpdate and passes the result to the repository.
 * - Terms-review conditions enforced here:
 *   C2: only allowlisted chats pass. The allowlist check runs first, and a dropped update carries
 *       no content (only a reason).
 *   C1/C5: data minimisation. Only the fields the signal pipeline needs are copied into the event:
 *       no sender identity (retention R3), no media bytes (only the media kind), and minimal metadata.
 *
 * Chat IDs are GramJS "marked" peer IDs, the same format discovery stores in telegram_sources:
 *   channels/supergroups "-100<channelId>", basic groups "-<chatId>".
 */
import type { TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';

/** Library-agnostic shape of a single Telegram update, built by the worker from GramJS objects. */
export type RawTelegramUpdate = RawMessageUpdate | RawDeleteUpdate;

export interface RawMessageUpdate {
  type: 'new' | 'edit';
  /** Marked peer ID, e.g. "-1001234567890". */
  chatId: string;
  messageId: number | string;
  /** Unix seconds. */
  date: number;
  /** Unix seconds; edits only. */
  editDate?: number;
  /** Message text, or the caption when the message has media. */
  text?: string;
  replyToMessageId?: number | string;
  mediaKind?: MediaKind;
  /** Service messages (pins, joins, title changes) are never stored. */
  isService?: boolean;
}

export interface RawDeleteUpdate {
  type: 'delete';
  /**
   * Marked peer ID. Telegram reports channel/supergroup deletions with the chat, but basic-group
   * deletions (UpdateDeleteMessages) carry only account-wide message IDs, so chatId is undefined.
   */
  chatId?: string;
  messageIds: Array<number | string>;
}

export type MediaKind = 'photo' | 'document' | 'video' | 'audio' | 'voice' | 'sticker' | 'other';

export interface DeleteEvent {
  kind: 'delete';
  /** Undefined for basic-group deletions; the worker resolves those among the workspace's group sources. */
  sourceTelegramChatId?: string;
  telegramMessageIds: string[];
}

export type DropReason =
  | 'NOT_ALLOWLISTED'
  | 'SERVICE_MESSAGE'
  | 'NO_TEXT'
  | 'TEXT_TOO_LONG'
  | 'MALFORMED';

export type NormalizeResult =
  | { action: 'ingest'; event: TelegramMessageEvent }
  | { action: 'delete'; event: DeleteEvent }
  | { action: 'drop'; reason: DropReason };

/**
 * Telegram limits message text to 4,096 characters and captions to 4,096 (premium). Anything far
 * beyond that is not a genuine message; it is refused rather than truncated so no partial text is
 * ever parsed into a signal.
 */
export const MAX_TEXT_LENGTH = 8192;

const MARKED_CHAT_ID = /^-\d{1,20}$/;
const SYNTHETIC_CHAT_ID = /^\d{1,20}$/; // fixture / mock IDs (positive); never produced by GramJS for groups
const MEDIA_KINDS: ReadonlySet<string> = new Set(['photo', 'document', 'video', 'audio', 'voice', 'sticker', 'other']);

/** Immutable set of allowlisted chat IDs for one workspace. */
export class Allowlist {
  private readonly chatIds: ReadonlySet<string>;

  constructor(sources: ReadonlyArray<{ telegramChatId: string; enabled: boolean }>) {
    this.chatIds = new Set(sources.filter((s) => s.enabled).map((s) => s.telegramChatId.trim()));
  }

  has(chatId: string | undefined): boolean {
    return chatId !== undefined && this.chatIds.has(chatId.trim());
  }

  get size(): number {
    return this.chatIds.size;
  }
}

/** Converts a raw MTProto peer to the marked chat ID format used everywhere in BucksLink. */
export function toMarkedChatId(peer: { channelId?: bigint | number | string; chatId?: bigint | number | string }): string | undefined {
  if (peer.channelId !== undefined && peer.channelId !== null) return `-100${String(peer.channelId)}`;
  if (peer.chatId !== undefined && peer.chatId !== null) return `-${String(peer.chatId)}`;
  return undefined; // user peers (private chats) are never ingested
}

function validChatId(chatId: unknown): chatId is string {
  return typeof chatId === 'string' && (MARKED_CHAT_ID.test(chatId) || SYNTHETIC_CHAT_ID.test(chatId));
}

function positiveIntegerString(value: unknown): string | undefined {
  const text = typeof value === 'number' ? (Number.isSafeInteger(value) ? String(value) : '') : typeof value === 'string' ? value.trim() : '';
  return /^[1-9]\d{0,19}$/.test(text) ? text : undefined;
}

function unixSecondsToIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Normalizes one raw update against one workspace's allowlist.
 * Order matters: the allowlist is checked before anything else is read or validated.
 */
export function normalizeTelegramUpdate(update: RawTelegramUpdate, allowlist: Allowlist): NormalizeResult {
  if (update.type === 'delete') return normalizeDelete(update, allowlist);

  // C2: allowlist first. A dropped update returns only a reason, never content.
  if (!validChatId(update.chatId) || !allowlist.has(update.chatId)) return { action: 'drop', reason: 'NOT_ALLOWLISTED' };

  if (update.isService) return { action: 'drop', reason: 'SERVICE_MESSAGE' };

  const telegramMessageId = positiveIntegerString(update.messageId);
  const messageAt = unixSecondsToIso(update.date);
  if (!telegramMessageId || !messageAt) return { action: 'drop', reason: 'MALFORMED' };

  let editedAt: string | undefined;
  if (update.type === 'edit' && update.editDate !== undefined) {
    editedAt = unixSecondsToIso(update.editDate);
    if (!editedAt) return { action: 'drop', reason: 'MALFORMED' };
  }

  // Media-only messages are not stored: no OCR or image analysis (C1), so they carry no signal text.
  const text = typeof update.text === 'string' ? update.text : '';
  if (text.trim().length === 0) return { action: 'drop', reason: 'NO_TEXT' };
  if (text.length > MAX_TEXT_LENGTH) return { action: 'drop', reason: 'TEXT_TOO_LONG' };

  const mediaKind = update.mediaKind && MEDIA_KINDS.has(update.mediaKind) ? update.mediaKind : undefined;
  const replyTo = update.replyToMessageId !== undefined ? positiveIntegerString(update.replyToMessageId) : undefined;

  // Built field by field: nothing from the raw update is spread in, so no unexpected field (for
  // example sender data added by a future worker change) can reach storage.
  const event: TelegramMessageEvent = {
    kind: update.type,
    sourceTelegramChatId: update.chatId,
    telegramMessageId,
    ...(replyTo ? { replyToTelegramMessageId: replyTo } : {}),
    ...(mediaKind ? { caption: text, media: { kind: mediaKind, reference: 'not-stored' } } : { text }),
    messageAt,
    ...(editedAt ? { editedAt } : {}),
    metadata: { origin: 'telegram' },
  };
  return { action: 'ingest', event };
}

function normalizeDelete(update: RawDeleteUpdate, allowlist: Allowlist): NormalizeResult {
  const ids = Array.isArray(update.messageIds)
    ? [...new Set(update.messageIds.map(positiveIntegerString).filter((id): id is string => id !== undefined))]
    : [];
  if (ids.length === 0) return { action: 'drop', reason: 'MALFORMED' };

  if (update.chatId !== undefined) {
    if (!validChatId(update.chatId) || !allowlist.has(update.chatId)) return { action: 'drop', reason: 'NOT_ALLOWLISTED' };
    return { action: 'delete', event: { kind: 'delete', sourceTelegramChatId: update.chatId, telegramMessageIds: ids } };
  }
  // Basic-group deletion without a chat: carries only IDs (no content), passed on for resolution.
  return { action: 'delete', event: { kind: 'delete', telegramMessageIds: ids } };
}

/** Content-free counters for logging (ADR-003 §7: counts only, never message text). */
export class DropCounters {
  private readonly counts = new Map<DropReason, number>();

  record(result: NormalizeResult): void {
    if (result.action === 'drop') this.counts.set(result.reason, (this.counts.get(result.reason) ?? 0) + 1);
  }

  snapshot(): Record<DropReason, number> {
    return {
      NOT_ALLOWLISTED: this.counts.get('NOT_ALLOWLISTED') ?? 0,
      SERVICE_MESSAGE: this.counts.get('SERVICE_MESSAGE') ?? 0,
      NO_TEXT: this.counts.get('NO_TEXT') ?? 0,
      TEXT_TOO_LONG: this.counts.get('TEXT_TOO_LONG') ?? 0,
      MALFORMED: this.counts.get('MALFORMED') ?? 0,
    };
  }
}
