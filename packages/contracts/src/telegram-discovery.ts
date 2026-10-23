export type TelegramConnectionStatus =
  | 'PENDING_AUTH'
  | 'REQUIRES_2FA'
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'ERROR';

export interface TelegramConnectionSummary {
  workspaceId: string;
  status: TelegramConnectionStatus;
  phoneNumber?: string;
  telegramUserId?: string;
  firstName?: string;
  username?: string;
  flowExpiresAt?: string;
  errorMessage?: string;
  attemptCount?: number;
  updatedAt: string;
}

export interface SendCodeRequest {
  phoneNumber: string;
}

export interface SendCodeResponse {
  status: 'PENDING_AUTH';
  phoneNumber: string;
  flowExpiresAt: string;
  message: string;
}

export interface SignInRequest {
  code: string;
  password?: string;
}

export interface SignInResponse {
  status: TelegramConnectionStatus;
  connection?: TelegramConnectionSummary;
  requiresPassword?: boolean;
  message?: string;
}

export interface DiscoveredChannel {
  id: string;
  workspaceId: string;
  telegramChatId: string;
  title: string;
  chatType: 'channel' | 'supergroup' | 'group';
  username?: string;
  isCreator: boolean;
  isAdmin: boolean;
  canSendMessages: boolean;
  participantsCount?: number;
  isSelected: boolean;
  discoveredAt: string;
}

export interface ChannelDirectoryResponse {
  channels: DiscoveredChannel[];
  total: number;
  hasConnection: boolean;
  connectionStatus?: TelegramConnectionStatus;
}

export interface SelectChannelRequest {
  telegramChatId: string;
  selected: boolean;
}

export interface SelectChannelResponse {
  channel: DiscoveredChannel;
  sourceCreated?: boolean;
}

export interface SyncChannelsResponse {
  syncedCount: number;
  channels: DiscoveredChannel[];
}

export interface DisconnectResponse {
  status: 'DISCONNECTED';
  message: string;
}
