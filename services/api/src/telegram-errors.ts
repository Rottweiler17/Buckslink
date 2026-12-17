/**
 * Maps Telegram/GramJS failures to safe, stable client responses (audit finding S5).
 * Raw adapter or library error text is never returned to clients. The server logs only the
 * Telegram RPC error code (for example PHONE_CODE_INVALID), never message text, phone numbers,
 * codes, passwords or session data.
 */

export interface ClientTelegramError {
  status: number;
  code: string;
  message: string;
}

type Mapping = ClientTelegramError;

const KNOWN_ERRORS: Record<string, Mapping> = {
  PHONE_NUMBER_INVALID: { status: 400, code: 'PHONE_NUMBER_INVALID', message: 'Telegram rejected this phone number. Check it is in international format, e.g. +15551234567.' },
  PHONE_NUMBER_UNOCCUPIED: { status: 400, code: 'PHONE_NUMBER_UNOCCUPIED', message: 'No Telegram account is registered with this phone number.' },
  PHONE_NUMBER_BANNED: { status: 400, code: 'PHONE_NUMBER_BANNED', message: 'Telegram reports this phone number as banned.' },
  PHONE_NUMBER_FLOOD: { status: 429, code: 'TELEGRAM_RATE_LIMIT', message: 'Telegram has temporarily blocked code requests for this number. Try again later.' },
  PHONE_CODE_INVALID: { status: 400, code: 'INVALID_CREDENTIALS', message: 'The confirmation code is incorrect.' },
  PHONE_CODE_EMPTY: { status: 400, code: 'INVALID_CREDENTIALS', message: 'The confirmation code is incorrect.' },
  PHONE_CODE_EXPIRED: { status: 400, code: 'CODE_EXPIRED', message: 'The confirmation code has expired. Request a new code.' },
  PASSWORD_HASH_INVALID: { status: 400, code: 'INVALID_CREDENTIALS', message: 'The two-step verification password is incorrect.' },
  PASSWORD_NOT_REQUIRED: { status: 400, code: 'PASSWORD_NOT_REQUIRED', message: 'Two-step verification is not enabled for this account.' },
  AUTH_KEY_UNREGISTERED: { status: 409, code: 'TELEGRAM_SESSION_INVALID', message: 'The Telegram session is no longer valid. Disconnect and connect again.' },
  SESSION_REVOKED: { status: 409, code: 'TELEGRAM_SESSION_INVALID', message: 'The Telegram session was revoked. Disconnect and connect again.' },
  SESSION_EXPIRED: { status: 409, code: 'TELEGRAM_SESSION_INVALID', message: 'The Telegram session has expired. Disconnect and connect again.' },
  USER_DEACTIVATED: { status: 409, code: 'TELEGRAM_SESSION_INVALID', message: 'This Telegram account is deactivated.' },
  USER_DEACTIVATED_BAN: { status: 409, code: 'TELEGRAM_SESSION_INVALID', message: 'This Telegram account is deactivated.' },
  API_ID_INVALID: { status: 500, code: 'TELEGRAM_CONFIGURATION_ERROR', message: 'Telegram rejected the server API credentials. Check TELEGRAM_API_ID and TELEGRAM_API_HASH.' },
  API_ID_PUBLISHED_FLOOD: { status: 500, code: 'TELEGRAM_CONFIGURATION_ERROR', message: 'Telegram rejected the server API credentials. Use your own api_id from my.telegram.org.' },
};

const GENERIC: Mapping = { status: 502, code: 'TELEGRAM_ERROR', message: 'The Telegram request failed. Please try again later.' };

/** Extracts a Telegram RPC error code (e.g. PHONE_CODE_INVALID) without exposing message text. */
export function extractTelegramErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'errorMessage' in error) {
    const value = (error as { errorMessage?: unknown }).errorMessage;
    if (typeof value === 'string' && /^[A-Z][A-Z0-9_]+$/.test(value)) return value;
  }
  if (error instanceof Error) {
    // GramJS: "400: PHONE_CODE_INVALID (caused by auth.SignIn)"; mock: "PHONE_CODE_INVALID: ...".
    const match = error.message.match(/^(?:\d{3}: )?([A-Z][A-Z0-9_]{2,})\b/);
    if (match) return match[1];
  }
  return undefined;
}

/** Our adapters raise this (safe, self-authored) message for FloodWaitError. */
const OWN_RATE_LIMIT = /^Telegram rate limit exceeded\. Please wait (\d+) seconds before retrying\.$/;

export function toClientTelegramError(error: unknown): ClientTelegramError {
  if (error instanceof Error) {
    const own = error.message.match(OWN_RATE_LIMIT);
    if (own) {
      return { status: 429, code: 'TELEGRAM_RATE_LIMIT', message: `Telegram rate limit reached. Please wait ${own[1]} seconds before retrying.` };
    }
  }
  const code = extractTelegramErrorCode(error);
  if (code && /^FLOOD_WAIT_\d+$/.test(code)) {
    return { status: 429, code: 'TELEGRAM_RATE_LIMIT', message: `Telegram rate limit reached. Please wait ${code.slice('FLOOD_WAIT_'.length)} seconds before retrying.` };
  }
  const mapping = (code && KNOWN_ERRORS[code]) || GENERIC;
  return { ...mapping };
}

/** Logs only the context label and the Telegram error code or error class. */
export function reportTelegramFailure(context: string, error: unknown): void {
  const code = extractTelegramErrorCode(error);
  const name = error instanceof Error ? error.name : 'unknown-error';
  console.error(`BucksLink Telegram ${context} failed.`, code ? `(telegram code: ${code})` : `(${name})`);
}
