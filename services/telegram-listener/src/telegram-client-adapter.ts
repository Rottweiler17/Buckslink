import { TelegramClient, Api, errors } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { computeCheck } from 'telegram/Password.js';

export interface DiscoveredDialog {
  chatId: string;
  title: string;
  chatType: 'channel' | 'supergroup' | 'group';
  username?: string;
  isCreator: boolean;
  isAdmin: boolean;
  canSendMessages: boolean;
  participantsCount?: number;
}

/** Upper bound on dialogs scanned per discovery sync. GramJS pages these 100 at a time. */
export const MAX_DISCOVERY_DIALOGS = 1000;

export interface DialogDiscoveryResult {
  dialogs: DiscoveredDialog[];
  /** True when the account has more dialogs than MAX_DISCOVERY_DIALOGS, so some were not scanned. */
  truncated: boolean;
  /** Total dialogs reported by Telegram (all chat types), when available. */
  totalDialogs?: number;
}

export type SignInResult =
  | { sessionString: string; user: { id: string; firstName: string; username?: string } }
  | { requires2FA: true; sessionString: string };

export interface ITelegramClientAdapter {
  sendCode(phoneNumber: string): Promise<{ phoneCodeHash: string; sessionString: string }>;
  signIn(params: {
    phoneNumber: string;
    phoneCodeHash: string;
    sessionString: string;
    code: string;
    password?: string;
  }): Promise<SignInResult>;
  getDialogs(sessionString: string): Promise<DialogDiscoveryResult>;
  disconnect(sessionString: string): Promise<void>;
}

export class GramJsTelegramClientAdapter implements ITelegramClientAdapter {
  private readonly apiId: number;
  private readonly apiHash: string;

  constructor(apiId?: number, apiHash?: string) {
    const rawId = apiId ?? Number(process.env.TELEGRAM_API_ID);
    const hash = apiHash ?? process.env.TELEGRAM_API_HASH;
    if (!rawId || isNaN(rawId) || !hash) {
      throw new Error('Valid TELEGRAM_API_ID (integer) and TELEGRAM_API_HASH are required for GramJsTelegramClientAdapter.');
    }
    this.apiId = rawId;
    this.apiHash = hash;
  }

  private createClient(sessionString = ''): TelegramClient {
    return new TelegramClient(new StringSession(sessionString), this.apiId, this.apiHash, {
      connectionRetries: 3,
    });
  }

  async sendCode(phoneNumber: string): Promise<{ phoneCodeHash: string; sessionString: string }> {
    const client = this.createClient('');
    try {
      await client.connect();
      const res = await client.sendCode(
        { apiId: this.apiId, apiHash: this.apiHash },
        phoneNumber,
        false
      );
      const sessionString = client.session.save() as unknown as string;
      return {
        phoneCodeHash: res.phoneCodeHash,
        sessionString,
      };
    } catch (err: unknown) {
      if (err instanceof errors.FloodWaitError) {
        throw new Error(`Telegram rate limit exceeded. Please wait ${err.seconds} seconds before retrying.`);
      }
      throw err;
    } finally {
      await client.destroy().catch(() => {}); // not disconnect(): that leaves GramJS's ping loop running
    }
  }

  async signIn(params: {
    phoneNumber: string;
    phoneCodeHash: string;
    sessionString: string;
    code: string;
    password?: string;
  }): Promise<SignInResult> {
    const client = this.createClient(params.sessionString);
    try {
      await client.connect();

      // If 2FA password was provided directly to resolve a requires2FA challenge:
      if (params.password) {
        const passwordSrpResult = await client.invoke(new Api.account.GetPassword());
        const passwordSrpCheck = await computeCheck(passwordSrpResult, params.password);
        const res = await client.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));
        const user = res instanceof Api.auth.Authorization ? (res.user as Api.User) : ((res as { user?: Api.User }).user ?? ({} as Api.User));
        return {
          sessionString: client.session.save() as unknown as string,
          user: {
            id: user.id ? user.id.toString() : '0',
            firstName: user.firstName || 'User',
            username: user.username || undefined,
          },
        };
      }

      // First attempt code sign-in
      try {
        const res = await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: params.phoneNumber,
            phoneCodeHash: params.phoneCodeHash,
            phoneCode: params.code,
          })
        );
        const user = res instanceof Api.auth.Authorization ? (res.user as Api.User) : ((res as { user?: Api.User }).user ?? ({} as Api.User));
        return {
          sessionString: client.session.save() as unknown as string,
          user: {
            id: user.id ? user.id.toString() : '0',
            firstName: user.firstName || 'User',
            username: user.username || undefined,
          },
        };
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'errorMessage' in err && (err as { errorMessage: string }).errorMessage === 'SESSION_PASSWORD_NEEDED') {
          return {
            requires2FA: true,
            sessionString: client.session.save() as unknown as string,
          };
        }
        throw err;
      }
    } catch (err: unknown) {
      if (err instanceof errors.FloodWaitError) {
        throw new Error(`Telegram rate limit exceeded. Please wait ${err.seconds} seconds before retrying.`);
      }
      throw err;
    } finally {
      await client.destroy().catch(() => {}); // not disconnect(): that leaves GramJS's ping loop running
    }
  }

  async getDialogs(sessionString: string): Promise<DialogDiscoveryResult> {
    const client = this.createClient(sessionString);
    try {
      await client.connect();
      // Previously capped at the first 100 dialogs. Scan up to MAX_DISCOVERY_DIALOGS (fetched
      // in pages of 100) and report truncation explicitly instead of silently dropping chats.
      const dialogs = await client.getDialogs({ limit: MAX_DISCOVERY_DIALOGS });
      const totalDialogs = typeof dialogs.total === 'number' ? dialogs.total : undefined;
      const truncated = totalDialogs !== undefined
        ? totalDialogs > dialogs.length
        : dialogs.length >= MAX_DISCOVERY_DIALOGS;
      const results: DiscoveredDialog[] = [];

      for (const d of dialogs) {
        // Only channels and groups (exclude private user chats for signal monitoring)
        if (!d.isChannel && !d.isGroup) {
          continue;
        }

        const entity = d.entity as (Api.Channel | Api.Chat | undefined);
        const isMegagroup = (entity && 'megagroup' in entity && Boolean(entity.megagroup)) ?? false;
        const chatType: 'channel' | 'supergroup' | 'group' = d.isChannel
          ? isMegagroup
            ? 'supergroup'
            : 'channel'
          : 'group';

        const isCreator = Boolean(entity && 'creator' in entity && entity.creator);
        const isAdmin = Boolean(entity && 'adminRights' in entity && entity.adminRights);
        const canSend = Boolean(
          isCreator ||
          isAdmin ||
          (entity && 'defaultBannedRights' in entity && !entity.defaultBannedRights?.sendMessages)
        );

        results.push({
          chatId: d.id ? d.id.toString() : '0',
          title: d.title || d.name || 'Unnamed Chat',
          chatType,
          username: entity && 'username' in entity && entity.username ? entity.username : undefined,
          isCreator,
          isAdmin,
          canSendMessages: canSend,
          participantsCount: entity && 'participantsCount' in entity && typeof entity.participantsCount === 'number' ? entity.participantsCount : undefined,
        });
      }

      return { dialogs: results, truncated, ...(totalDialogs !== undefined ? { totalDialogs } : {}) };
    } catch (err: unknown) {
      if (err instanceof errors.FloodWaitError) {
        throw new Error(`Telegram rate limit exceeded. Please wait ${err.seconds} seconds before retrying.`);
      }
      throw err;
    } finally {
      await client.destroy().catch(() => {}); // not disconnect(): that leaves GramJS's ping loop running
    }
  }

  async disconnect(sessionString: string): Promise<void> {
    const client = this.createClient(sessionString);
    try {
      await client.connect();
      await client.invoke(new Api.auth.LogOut());
    } catch {
      // Best-effort logout; ignore if already logged out or revoked
    } finally {
      await client.destroy().catch(() => {}); // not disconnect(): that leaves GramJS's ping loop running
    }
  }
}

export class MockTelegramClientAdapter implements ITelegramClientAdapter {
  private flows: Map<string, { phoneNumber: string; phoneCodeHash: string; code: string; has2FA?: boolean; password?: string }> = new Map();
  public mockDialogs: DiscoveredDialog[] = [
    {
      chatId: '10001',
      title: 'Synthetic Gold Signals',
      chatType: 'channel',
      username: 'synthetic_gold_signals',
      isCreator: false,
      isAdmin: false,
      canSendMessages: false,
      participantsCount: 15400,
    },
    {
      chatId: '20002',
      title: 'Live E2E Verification Source',
      chatType: 'channel',
      username: 'e2e_signals_vip',
      isCreator: true,
      isAdmin: true,
      canSendMessages: true,
      participantsCount: 850,
    },
    {
      chatId: '30003',
      title: 'Forex Major Scalps Private',
      chatType: 'supergroup',
      username: 'forex_scalps_private',
      isCreator: false,
      isAdmin: false,
      canSendMessages: true,
      participantsCount: 320,
    },
  ];

  public nextError?: Error;
  /** Simulates an account with more dialogs than the discovery scan covers. */
  public mockTruncated = false;

  async sendCode(phoneNumber: string): Promise<{ phoneCodeHash: string; sessionString: string }> {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = undefined;
      throw err;
    }
    const phoneCodeHash = `mock_hash_${Date.now()}`;
    const code = '12345';
    const has2FA = phoneNumber.endsWith('222'); // synthetic 2FA trigger
    const sessionString = `mock_preauth_session_${Date.now()}`;

    this.flows.set(phoneNumber, {
      phoneNumber,
      phoneCodeHash,
      code,
      has2FA,
      password: has2FA ? 'Secret2FA!' : undefined,
    });

    return { phoneCodeHash, sessionString };
  }

  async signIn(params: {
    phoneNumber: string;
    phoneCodeHash: string;
    sessionString: string;
    code: string;
    password?: string;
  }): Promise<SignInResult> {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = undefined;
      throw err;
    }

    const flow = this.flows.get(params.phoneNumber);
    if (!flow || flow.phoneCodeHash !== params.phoneCodeHash) {
      throw new Error('PHONE_CODE_EXPIRED: Authentication flow expired or invalid code hash.');
    }

    // Mirrors GramJsTelegramClientAdapter: when a password is supplied, only the SRP password
    // check runs (the code was accepted in the earlier step), so the code is not re-verified.
    if (params.password !== undefined) {
      if (!flow.has2FA) {
        throw new Error('PASSWORD_NOT_REQUIRED: Two-step verification is not enabled for this account.');
      }
      if (params.password !== flow.password) {
        throw new Error('PASSWORD_HASH_INVALID: The 2FA password provided is incorrect.');
      }
      return {
        sessionString: `mock_authenticated_session_${params.phoneNumber}`,
        user: { id: '999888777', firstName: 'TestTrader', username: 'buckslink_tester' },
      };
    }

    if (params.code !== flow.code) {
      throw new Error('PHONE_CODE_INVALID: The confirmation code entered is incorrect.');
    }

    if (flow.has2FA && !params.password) {
      return {
        requires2FA: true,
        sessionString: params.sessionString,
      };
    }

    if (flow.has2FA && params.password !== flow.password) {
      throw new Error('PASSWORD_HASH_INVALID: The 2FA password provided is incorrect.');
    }

    return {
      sessionString: `mock_authenticated_session_${params.phoneNumber}`,
      user: {
        id: '999888777',
        firstName: 'TestTrader',
        username: 'buckslink_tester',
      },
    };
  }

  async getDialogs(sessionString: string): Promise<DialogDiscoveryResult> {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = undefined;
      throw err;
    }
    if (!sessionString || !sessionString.startsWith('mock_authenticated_session_')) {
      throw new Error('AUTH_KEY_UNREGISTERED: Session is not authenticated.');
    }
    return { dialogs: [...this.mockDialogs], truncated: this.mockTruncated };
  }

  async disconnect(_sessionString: string): Promise<void> {
    void _sessionString;
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = undefined;
      throw err;
    }
    // Mock disconnect cleanly succeeds
  }
}
