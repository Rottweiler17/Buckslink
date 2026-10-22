export type MessageEventKind = 'new' | 'edit';

export interface TelegramMessageEvent {
  kind: MessageEventKind;
  sourceTelegramChatId: string;
  telegramMessageId: string;
  replyToTelegramMessageId?: string;
  text?: string;
  caption?: string;
  messageAt: string;
  editedAt?: string;
  media?: { kind: string; reference: string };
  metadata?: Record<string, string | number | boolean | null>;
}

export interface SourceInput {
  telegramChatId: string;
  displayTitle: string;
  enabled: boolean;
}
