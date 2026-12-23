/**
 * Milestone 5B, steps 3 and 3b: long-lived Telegram update reception (ADR-003).
 *
 * LISTEN-ONLY (terms review C3/C6). This file must never reference read-receipt, online-status,
 * typing, send/forward/react/join/leave, or history-fetch APIs. tests/ingest-worker.test.ts scans it
 * and fails if it does.
 *
 * The GramJS client receives updates passively: connect, one getMe() call (Telegram only starts
 * pushing updates to a connection after it has made a request), then one raw-update handler. Raw
 * updates (rather than GramJS's message events) are used because they carry the MTProto sequence
 * numbers (`pts`, `pts_count`) that bounded gap recovery needs.
 *
 * Step 3b: the only other Telegram calls are the ADR-003 §5 exception, update-state recovery:
 *   - updates.getState: the account's current update position (first start, or after a lost state);
 *   - updates.getDifference: updates the account missed since a stored position (capped);
 *   - updates.getChannelDifference: the same for one allowlisted channel, at most 5 pages of 100.
 * None of these mark anything read or change online status. Bounding (24 h / 500 per chat) is applied
 * by the worker (ingest-catchup.ts); this file only fetches and maps.
 *
 * Mapping from GramJS objects to RawTelegramUpdate is done by pure functions so it can be tested
 * without GramJS. No sender fields are ever copied.
 */
import { Api, TelegramClient, helpers } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { Raw } from 'telegram/events/Raw.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { PromisedNetSockets } from 'telegram/extensions/PromisedNetSockets.js';
import { UpdateConnectionState } from 'telegram/network/index.js';
import { ConnectionGuard, connectionErrorCode, type SocketClass } from './connection-guard.js';
import {
  ACCOUNT_DIFFERENCE_MAX_SLICES,
  ACCOUNT_PTS_TOTAL_LIMIT,
  CHANNEL_DIFFERENCE_MAX_PAGES,
  CHANNEL_DIFFERENCE_PAGE_LIMIT,
  NEW_CHANNEL_LOOKBACK,
  type AccountUpdateState,
  type LostRange,
  type MissedUpdatesRequest,
  type MissedUpdatesResult,
  type SequenceMark,
} from './ingest-catchup.js';
import { extractTelegramErrorCode } from '../../api/src/telegram-errors.js';
import { toMarkedChatId, type MediaKind, type RawDeleteUpdate, type RawMessageUpdate, type RawTelegramUpdate } from './ingest-normalizer.js';

export interface UpdateSourceHandlers {
  /** Called for every received update, in arrival order. */
  onUpdate(update: RawTelegramUpdate): void;
  /**
   * Called after onUpdate (or alone, for updates that carry no message) with the update's position in
   * its MTProto sequence, in arrival order. Optional so simple sources need not report it.
   */
  onSequence?(mark: SequenceMark): void;
  /** The connection failed after start() succeeded. The worker stops this source and decides on retry. */
  onError(error: unknown): void;
  /** A library error that did not end the connection (error class name only, never its text). */
  onNotice?(code: string): void;
}

export interface ITelegramUpdateSource {
  start(sessionString: string, handlers: UpdateSourceHandlers): Promise<void>;
  /** True while the underlying connection is up. Polled by the worker on each tick. */
  isConnected(): boolean;
  /** Disconnects without logging the session out. */
  stop(): Promise<void>;
  /** Step 3b. The account's current update position (updates.getState). */
  getUpdateState?(): Promise<AccountUpdateState>;
  /** Step 3b. Updates missed since the given position, capped by request count. Unbounded by age/count. */
  fetchMissedUpdates?(request: MissedUpdatesRequest): Promise<MissedUpdatesResult>;
}

// ---------------------------------------------------------------------------------------------
// Pure mapping (duck-typed on GramJS TL objects so it is testable with plain objects)
// ---------------------------------------------------------------------------------------------

type IdLike = { toString(): string };

export interface GramJsPeerLike {
  className?: string;
  channelId?: IdLike;
  chatId?: IdLike;
  userId?: IdLike;
}

export interface GramJsMessageLike {
  id: number;
  date: number;
  editDate?: number;
  message?: string;
  className?: string;
  action?: unknown;
  media?: { className?: string; document?: { mimeType?: string } } | null;
  replyTo?: { replyToMsgId?: number } | null;
  /** GramJS's computed marked chat ID (present on messages built by GramJS events). */
  chatId?: IdLike | null;
  /** Raw peer (present on every TL message). */
  peerId?: GramJsPeerLike | null;
}

function mediaKindOf(media: GramJsMessageLike['media']): MediaKind | undefined {
  if (!media || !media.className) return undefined;
  switch (media.className) {
    case 'MessageMediaEmpty':
    case 'MessageMediaWebPage': // link preview on a text message: not media content
      return undefined;
    case 'MessageMediaPhoto':
      return 'photo';
    case 'MessageMediaDocument': {
      const mime = media.document?.mimeType ?? '';
      if (mime.startsWith('video/')) return 'video';
      if (mime === 'audio/ogg') return 'voice';
      if (mime.startsWith('audio/')) return 'audio';
      if (mime === 'image/webp' || mime === 'application/x-tgsticker' || mime === 'video/webm') return 'sticker';
      return 'document';
    }
    default:
      return 'other';
  }
}

/** Marked chat ID from a raw peer. User peers (private chats) give undefined: never ingested. */
export function markedChatIdOfPeer(peer: GramJsPeerLike | null | undefined): string | undefined {
  if (!peer) return undefined;
  if (peer.channelId !== undefined && peer.channelId !== null) return toMarkedChatId({ channelId: peer.channelId.toString() });
  if (peer.chatId !== undefined && peer.chatId !== null) return toMarkedChatId({ chatId: peer.chatId.toString() });
  return undefined;
}

/** Maps a GramJS message (new or edited) to the normalizer's input. Copies no sender fields. */
export function mapGramJsMessage(type: 'new' | 'edit', message: GramJsMessageLike): RawMessageUpdate | undefined {
  if (message.className === 'MessageEmpty') return undefined;
  const chatId = markedChatIdOfPeer(message.peerId) ?? (message.chatId ? message.chatId.toString() : undefined);
  if (!chatId) return undefined;
  const mediaKind = mediaKindOf(message.media);
  return {
    type,
    chatId,
    messageId: message.id,
    date: message.date,
    ...(type === 'edit' && typeof message.editDate === 'number' ? { editDate: message.editDate } : {}),
    ...(typeof message.message === 'string' ? { text: message.message } : {}),
    ...(message.replyTo?.replyToMsgId ? { replyToMessageId: message.replyTo.replyToMsgId } : {}),
    ...(mediaKind ? { mediaKind } : {}),
    isService: message.className === 'MessageService' || message.action !== undefined,
  };
}

/** Maps a GramJS deletion. Channel deletions carry a PeerChannel; basic-group deletions carry no chat. */
export function mapGramJsDeletion(deletedIds: number[], peer?: { channelId?: IdLike } | null): RawDeleteUpdate {
  const chatId = peer?.channelId !== undefined ? toMarkedChatId({ channelId: peer.channelId.toString() }) : undefined;
  return { type: 'delete', ...(chatId ? { chatId } : {}), messageIds: deletedIds };
}

export interface GramJsUpdateLike {
  className?: string;
  message?: GramJsMessageLike | string;
  messages?: number[];
  channelId?: IdLike;
  chatId?: IdLike;
  id?: number;
  date?: number;
  pts?: number;
  ptsCount?: number;
  replyTo?: { replyToMsgId?: number } | null;
}

export interface MappedRawUpdate {
  update?: RawTelegramUpdate;
  sequence?: SequenceMark;
  /** updateChannelTooLong: the channel has more missed updates than fit in an account difference. */
  channelTooLong?: { chatId: string; pts?: number };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Maps one raw MTProto update (live, or from a difference's other_updates) to the normalizer input
 * plus its sequence position. Updates that carry no message but do carry pts/pts_count (read
 * receipts, pins, ...) yield only a sequence mark so the position stays contiguous.
 */
export function mapGramJsRawUpdate(raw: GramJsUpdateLike): MappedRawUpdate {
  const name = raw.className ?? '';
  const message = typeof raw.message === 'object' && raw.message !== null ? raw.message : undefined;
  let update: RawTelegramUpdate | undefined;
  let channelChat: string | undefined;

  switch (name) {
    case 'UpdateNewMessage':
    case 'UpdateNewChannelMessage':
    case 'UpdateEditMessage':
    case 'UpdateEditChannelMessage': {
      if (message) {
        update = mapGramJsMessage(name.startsWith('UpdateEdit') ? 'edit' : 'new', message);
        if (name.endsWith('ChannelMessage')) channelChat = markedChatIdOfPeer(message.peerId) ?? update?.chatId;
      }
      break;
    }
    case 'UpdateDeleteMessages':
      update = mapGramJsDeletion(raw.messages ?? []);
      break;
    case 'UpdateDeleteChannelMessages':
      update = mapGramJsDeletion(raw.messages ?? [], { channelId: raw.channelId });
      channelChat = raw.channelId !== undefined ? toMarkedChatId({ channelId: raw.channelId.toString() }) : undefined;
      break;
    case 'UpdateShortChatMessage':
      // Basic-group message in short form (no media field in this constructor).
      if (raw.chatId !== undefined && typeof raw.id === 'number' && typeof raw.date === 'number') {
        update = {
          type: 'new',
          chatId: toMarkedChatId({ chatId: raw.chatId.toString() }) as string,
          messageId: raw.id,
          date: raw.date,
          ...(typeof raw.message === 'string' ? { text: raw.message } : {}),
          ...(raw.replyTo?.replyToMsgId ? { replyToMessageId: raw.replyTo.replyToMsgId } : {}),
          isService: false,
        };
      }
      break;
    case 'UpdateShortMessage':
      break; // private chat: never ingested, sequence only
    case 'UpdateChannelTooLong': {
      const chatId = raw.channelId !== undefined ? toMarkedChatId({ channelId: raw.channelId.toString() }) : undefined;
      return chatId ? { channelTooLong: { chatId, ...(isCount(raw.pts) ? { pts: raw.pts } : {}) } } : {};
    }
    default:
      if (raw.channelId !== undefined) channelChat = toMarkedChatId({ channelId: raw.channelId.toString() });
  }

  let sequence: SequenceMark | undefined;
  if (isCount(raw.pts) && isCount(raw.ptsCount)) {
    const date = message?.date ?? raw.date;
    sequence = channelChat
      ? { scope: 'channel', chatId: channelChat, pts: raw.pts, ptsCount: raw.ptsCount }
      : { scope: 'account', pts: raw.pts, ptsCount: raw.ptsCount, ...(typeof date === 'number' ? { date } : {}) };
  }
  return { ...(update ? { update } : {}), ...(sequence ? { sequence } : {}) };
}

/**
 * Maps the content of one difference page into normalizer input: new_messages first, then
 * other_updates (edits, deletions) in server order, as Telegram documents for applying a difference.
 */
export function mapDifferencePage(newMessages: readonly GramJsMessageLike[], otherUpdates: readonly GramJsUpdateLike[]): {
  updates: RawTelegramUpdate[];
  channelTooLong: Array<{ chatId: string; pts?: number }>;
} {
  const updates: RawTelegramUpdate[] = [];
  const channelTooLong: Array<{ chatId: string; pts?: number }> = [];
  for (const message of newMessages) {
    const mapped = mapGramJsMessage('new', message);
    if (mapped) updates.push(mapped);
  }
  for (const other of otherUpdates) {
    const mapped = mapGramJsRawUpdate(other);
    if (mapped.update) updates.push(mapped.update);
    if (mapped.channelTooLong) channelTooLong.push(mapped.channelTooLong);
  }
  return { updates, channelTooLong };
}

type LongId = Api.InputChannel['accessHash'];

const stateOf = (s: { pts: number; qts: number; date: number; seq: number }): AccountUpdateState => ({ pts: s.pts, qts: s.qts, date: s.date, seq: s.seq });

// ---------------------------------------------------------------------------------------------
// GramJS implementation
// ---------------------------------------------------------------------------------------------

/** Whole connect + first request. */
export const START_TIMEOUT_MS = 45_000;
/** One recovery request. Above floodSleepThreshold, so a short FLOOD_WAIT is still waited out. */
export const REQUEST_TIMEOUT_MS = 90_000;
export const CONNECT_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;

export interface GramJsUpdateSourceOptions {
  /** Test seam: the socket implementation. */
  socket?: SocketClass;
  startTimeoutMs?: number;
}

export class GramJsUpdateSource implements ITelegramUpdateSource {
  private client?: TelegramClient;
  private guard = new ConnectionGuard();

  constructor(private readonly apiId: number, private readonly apiHash: string, private readonly options: GramJsUpdateSourceOptions = {}) {}

  async start(sessionString: string, handlers: UpdateSourceHandlers): Promise<void> {
    const guard = new ConnectionGuard();
    this.guard = guard;
    const client = new TelegramClient(new StringSession(sessionString), this.apiId, this.apiHash, {
      // One attempt: the worker owns retries, so each one gets backoff and gap recovery.
      connectionRetries: 1,
      autoReconnect: true,
      networkSocket: guard.socketClass(this.options.socket ?? PromisedNetSockets, CONNECT_TIMEOUT_MS),
      // GramJS sleeps through short FLOOD_WAITs itself; longer ones surface as errors (C7).
      floodSleepThreshold: 60,
      // Library output is off: its errors arrive through onError below and are logged as codes.
      baseLogger: new Logger(LogLevel.NONE),
    });
    this.client = client;

    let started = false;
    let connectError: string | undefined;
    const lost = (code: string): void => {
      if (guard.closed) return;
      if (started) handlers.onError(new Error(code));
      else connectError = code;
    };
    // Ping timeouts, failed reconnects and receive errors. GramJS would retry some of these on its
    // own, but silently: updates missed meanwhile would not be recovered, so the worker reconnects.
    client.onError = async (error: Error) => {
      const code = connectionErrorCode(error);
      if (code) lost(code);
      else if (!guard.closed) handlers.onNotice?.(error instanceof Error ? error.name : 'UNKNOWN_ERROR');
    };

    const connect = async (): Promise<void> => {
      if (!(await client.connect())) throw new Error(connectError ?? 'CONNECTION_LOST');
      // Telegram delivers updates to a connection only after it has made a request. getMe is a
      // harmless read of the account itself; it does not change online status or read state.
      await client.getMe();
    };
    await guard.run(connect(), this.options.startTimeoutMs ?? START_TIMEOUT_MS, 'START_TIMEOUT');

    client.addEventHandler((raw: unknown) => {
      if (guard.closed) return;
      if (raw instanceof UpdateConnectionState) {
        // GramJS dropped its connection and is replacing it. It also reports a merely slow ping this
        // way, so check that the connection is really down. Now, not later: a replacement can be up
        // within milliseconds, and updates missed in between still need recovery.
        if (raw.state === UpdateConnectionState.broken) lost('CONNECTION_LOST');
        else if (raw.state === UpdateConnectionState.disconnected && !client.connected) lost('CONNECTION_LOST');
        return;
      }
      const mapped = mapGramJsRawUpdate(raw as GramJsUpdateLike);
      if (mapped.update) handlers.onUpdate(mapped.update);
      if (mapped.sequence) handlers.onSequence?.(mapped.sequence);
    }, new Raw({}));
    started = true;
  }

  isConnected(): boolean {
    return !this.guard.closed && Boolean(this.client?.connected);
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    // destroy(), not disconnect(): only destroy() ends GramJS's ping loop. It does not log out.
    const destroyed = client?.destroy();
    this.guard.close();
    if (destroyed) await new ConnectionGuard().run(destroyed, STOP_TIMEOUT_MS, 'STOP_TIMEOUT').catch(() => {});
  }

  /** Every recovery request has a deadline and fails at once if the connection is stopped. */
  private request<T>(work: Promise<T>): Promise<T> {
    return this.guard.run(work, REQUEST_TIMEOUT_MS, 'REQUEST_TIMEOUT');
  }

  private requireClient(): TelegramClient {
    if (!this.client) throw new Error('NOT_STARTED');
    return this.client;
  }

  async getUpdateState(): Promise<AccountUpdateState> {
    const state = await this.request(this.requireClient().invoke(new Api.updates.GetState()));
    return stateOf(state);
  }

  async fetchMissedUpdates(request: MissedUpdatesRequest): Promise<MissedUpdatesResult> {
    const client = this.requireClient();
    const updates: RawTelegramUpdate[] = [];
    const lost: LostRange[] = [];
    const channelPts = new Map(request.channelPts);
    const accessHashes = new Map<string, LongId>(); // marked channel chat ID -> access hash
    const tooLong = new Map<string, number | undefined>();
    let account = { ...request.account };
    let requests = 0;

    const rememberChats = (chats: readonly Api.TypeChat[]): void => {
      for (const chat of chats) {
        if (chat instanceof Api.Channel && chat.accessHash !== undefined) {
          accessHashes.set(toMarkedChatId({ channelId: chat.id.toString() }) as string, chat.accessHash);
        }
      }
    };

    // 1. Account sequence: basic groups, plus channel messages Telegram includes directly.
    for (let slice = 0; ; slice += 1) {
      requests += 1;
      const diff = await this.request(client.invoke(new Api.updates.GetDifference({ pts: account.pts, date: account.date, qts: account.qts, ptsTotalLimit: ACCOUNT_PTS_TOTAL_LIMIT })));
      if (diff instanceof Api.updates.DifferenceEmpty) {
        account = { ...account, date: diff.date, seq: diff.seq };
        break;
      }
      if (diff instanceof Api.updates.DifferenceTooLong) {
        lost.push({ reason: 'UPDATE_STATE_LOST' });
        requests += 1;
        account = await this.getUpdateState();
        break;
      }
      rememberChats(diff.chats);
      const page = mapDifferencePage(diff.newMessages as unknown as GramJsMessageLike[], diff.otherUpdates as unknown as GramJsUpdateLike[]);
      updates.push(...page.updates);
      for (const entry of page.channelTooLong) tooLong.set(entry.chatId, entry.pts);
      if (diff instanceof Api.updates.Difference) {
        account = stateOf(diff.state);
        break;
      }
      account = stateOf(diff.intermediateState);
      if (slice + 1 >= ACCOUNT_DIFFERENCE_MAX_SLICES) {
        // Request cap reached: skip the rest of the backlog honestly and resume from now.
        lost.push({ reason: 'CATCHUP_COUNT_LIMIT' });
        requests += 1;
        account = await this.getUpdateState();
        break;
      }
    }

    // 2. Channels Telegram reported as having more missed updates, plus channels with a known live hole.
    const channels = new Set<string>([...tooLong.keys(), ...(request.recheckChannelIds ?? [])]);
    for (const chatId of channels) {
      if (!request.allowlistedChannelIds.has(chatId)) continue; // never fetch anything for other chats
      const known = request.channelPts.get(chatId);
      const reported = tooLong.get(chatId);
      // `reported` is the channel's current position: starting there would skip everything missed.
      const since = known === undefined ? request.recoverSince?.get(chatId) : undefined;
      const startPts = known ?? (reported !== undefined && since !== undefined ? Math.max(1, reported - NEW_CHANNEL_LOOKBACK) : undefined);
      // True once the look-back is known to reach the moment listening stopped.
      let reachedSince = since === undefined || startPts === 1;
      const collect = (found: readonly RawTelegramUpdate[]): void => {
        if (since === undefined) {
          updates.push(...found);
          return;
        }
        if (found.some((u) => u.type === 'new' && u.date <= since)) reachedSince = true;
        updates.push(...found.filter((u) => u.type === 'delete' || u.date > since));
      };
      const channelId = chatId.slice(4); // strip "-100"
      let accessHash = accessHashes.get(chatId);
      if (accessHash === undefined) {
        // Entity cache (filled from live updates); no network call when cached.
        const input = await this.request(client.getInputEntity(helpers.returnBigInt(chatId))).catch(() => undefined);
        if (input instanceof Api.InputPeerChannel) accessHash = input.accessHash;
      }
      if (startPts === undefined || accessHash === undefined) {
        lost.push({ chatId, reason: 'UPDATE_STATE_LOST' });
        channelPts.delete(chatId);
        continue;
      }
      const channel = new Api.InputChannel({ channelId: helpers.returnBigInt(channelId), accessHash });
      let pts: number | undefined = startPts;
      for (let page = 0; ; page += 1) {
        requests += 1;
        let diff: Api.updates.TypeChannelDifference;
        try {
          diff = await this.request(client.invoke(new Api.updates.GetChannelDifference({ channel, filter: new Api.ChannelMessagesFilterEmpty(), pts: pts as number, limit: CHANNEL_DIFFERENCE_PAGE_LIMIT })));
        } catch (error) {
          // A look-back position is our own guess. If Telegram refuses it, retrying cannot help.
          if (since === undefined || !/^(PERSISTENT_TIMESTAMP_|CHANNEL_)/.test(extractTelegramErrorCode(error) ?? '')) throw error;
          reachedSince = false;
          pts = reported;
          break;
        }
        if (diff instanceof Api.updates.ChannelDifferenceEmpty) {
          pts = diff.pts;
          break;
        }
        if (diff instanceof Api.updates.ChannelDifferenceTooLong) {
          // More than one page behind: Telegram returns its latest messages and a new position.
          lost.push({ chatId, reason: 'UPDATE_STATE_LOST' });
          reachedSince = true; // the gap is already recorded
          const page2 = mapDifferencePage(diff.messages as unknown as GramJsMessageLike[], []);
          collect(page2.updates);
          const dialogPts = (diff.dialog as unknown as { pts?: number }).pts;
          if (typeof dialogPts === 'number') pts = dialogPts;
          break;
        }
        const mapped = mapDifferencePage(diff.newMessages as unknown as GramJsMessageLike[], diff.otherUpdates as unknown as GramJsUpdateLike[]);
        collect(mapped.updates);
        pts = diff.pts;
        if (diff.final) break;
        if (page + 1 >= CHANNEL_DIFFERENCE_MAX_PAGES) {
          // 500-message cap reached: the rest is skipped. Forget the position so the next live update
          // re-adopts it, instead of a later recheck paging on past the cap.
          lost.push({ chatId, reason: 'CATCHUP_COUNT_LIMIT' });
          reachedSince = true;
          pts = undefined;
          break;
        }
      }
      if (!reachedSince) lost.push({ chatId, reason: 'UPDATE_STATE_LOST' });
      if (pts === undefined) channelPts.delete(chatId);
      else channelPts.set(chatId, pts);
    }

    // Never report a half-finished recovery as complete: that would save a position past missed messages.
    if (this.guard.closed) throw new Error('CONNECTION_LOST');
    return { updates, account, channelPts, lost, requests };
  }
}
