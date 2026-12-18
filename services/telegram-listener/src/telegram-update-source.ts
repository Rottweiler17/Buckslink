/**
 * Milestone 5B, step 3: long-lived Telegram update reception (ADR-003).
 *
 * LISTEN-ONLY (terms review C3/C6). This file must never reference read-receipt, online-status,
 * typing, send/forward/react/join/leave, or history-fetch APIs. tests/ingest-worker.test.ts scans it
 * and fails if it does.
 *
 * The GramJS client receives updates passively: connect, one getMe() call (Telegram only starts
 * pushing updates to a connection after it has made a request), then event handlers. Mapping from
 * GramJS objects to RawTelegramUpdate is done by pure functions so it can be tested without GramJS.
 */
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import { EditedMessage, type EditedMessageEvent } from 'telegram/events/EditedMessage.js';
import { DeletedMessage, type DeletedMessageEvent } from 'telegram/events/DeletedMessage.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { toMarkedChatId, type MediaKind, type RawDeleteUpdate, type RawMessageUpdate, type RawTelegramUpdate } from './ingest-normalizer.js';

export interface UpdateSourceHandlers {
  /** Called for every received update, in arrival order. */
  onUpdate(update: RawTelegramUpdate): void;
  /** Connection-level failure (lost connection, revoked session). The worker decides on retry. */
  onError(error: unknown): void;
}

export interface ITelegramUpdateSource {
  start(sessionString: string, handlers: UpdateSourceHandlers): Promise<void>;
  /** True while the underlying connection is up. Polled by the worker on each tick. */
  isConnected(): boolean;
  /** Disconnects without logging the session out. */
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Pure mapping (duck-typed on GramJS Api.Message so it is testable with plain objects)
// ---------------------------------------------------------------------------------------------

export interface GramJsMessageLike {
  id: number;
  date: number;
  editDate?: number;
  message?: string;
  className?: string;
  action?: unknown;
  media?: { className?: string; document?: { mimeType?: string } } | null;
  replyTo?: { replyToMsgId?: number } | null;
  chatId?: { toString(): string } | null;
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

/** Maps a GramJS message (new or edited) to the normalizer's input. Copies no sender fields. */
export function mapGramJsMessage(type: 'new' | 'edit', message: GramJsMessageLike): RawMessageUpdate | undefined {
  const chatId = message.chatId ? message.chatId.toString() : undefined;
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
export function mapGramJsDeletion(deletedIds: number[], peer?: { channelId?: { toString(): string } } | null): RawDeleteUpdate {
  const chatId = peer?.channelId !== undefined ? toMarkedChatId({ channelId: peer.channelId.toString() }) : undefined;
  return { type: 'delete', ...(chatId ? { chatId } : {}), messageIds: deletedIds };
}

// ---------------------------------------------------------------------------------------------
// GramJS implementation
// ---------------------------------------------------------------------------------------------

export class GramJsUpdateSource implements ITelegramUpdateSource {
  private client?: TelegramClient;

  constructor(private readonly apiId: number, private readonly apiHash: string) {}

  async start(sessionString: string, handlers: UpdateSourceHandlers): Promise<void> {
    const client = new TelegramClient(new StringSession(sessionString), this.apiId, this.apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      // GramJS sleeps through short FLOOD_WAITs itself; longer ones surface as errors (C7).
      floodSleepThreshold: 60,
      // Library logs at warn+ only; BucksLink never logs message content.
      baseLogger: new Logger(LogLevel.WARN),
    });
    this.client = client;

    await client.connect();
    // Telegram delivers updates to a connection only after it has made a request. getMe is a
    // harmless read of the account itself; it does not change online status or read state.
    await client.getMe();

    client.addEventHandler((event: NewMessageEvent) => {
      const raw = mapGramJsMessage('new', event.message as unknown as GramJsMessageLike);
      if (raw) handlers.onUpdate(raw);
    }, new NewMessage({}));

    client.addEventHandler((event: EditedMessageEvent) => {
      const raw = mapGramJsMessage('edit', event.message as unknown as GramJsMessageLike);
      if (raw) handlers.onUpdate(raw);
    }, new EditedMessage({}));

    client.addEventHandler((event: DeletedMessageEvent) => {
      handlers.onUpdate(mapGramJsDeletion(event.deletedIds ?? [], event.peer as { channelId?: { toString(): string } } | undefined));
    }, new DeletedMessage({}));
  }

  isConnected(): boolean {
    return Boolean(this.client?.connected);
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client) await client.disconnect().catch(() => {});
  }
}
