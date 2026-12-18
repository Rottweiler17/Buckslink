/**
 * Milestone 5B step 5: ingestion status shown in /health and the dashboard (ADR-003 §7).
 * Derived from the worker's heartbeat and status on telegram_connections; no message content.
 */

/** What the dashboard and /health report for a Telegram account's ingestion. */
export type IngestionState =
  | 'not-connected' // no CONNECTED Telegram account
  | 'not-listening' // connected, but the worker has never run, was stopped, or ingestion is off
  | 'starting'
  | 'listening'
  | 'catching-up'
  | 'backoff' // temporary Telegram/network problem; the worker retries
  | 'error' // the session is unusable (e.g. revoked); reconnect the account
  | 'stale'; // the worker was listening but its heartbeat stopped (crashed or hung)

/** The worker writes a heartbeat every ~10 s; six missed ticks mean it is no longer alive. */
export const INGEST_HEARTBEAT_STALE_MS = 60_000;

export function deriveIngestionState(input: {
  connectionStatus?: string;
  ingestStatus?: string;
  heartbeatAt?: string;
  nowMs: number;
}): IngestionState {
  if (input.connectionStatus !== 'CONNECTED') return 'not-connected';
  if (!input.ingestStatus || input.ingestStatus === 'STOPPED') return 'not-listening';
  // A fatal error stays an error even after the worker exits: it needs the owner to act.
  if (input.ingestStatus === 'ERROR') return 'error';
  const beat = input.heartbeatAt ? Date.parse(input.heartbeatAt) : Number.NaN;
  if (!Number.isFinite(beat) || input.nowMs - beat > INGEST_HEARTBEAT_STALE_MS) return 'stale';
  switch (input.ingestStatus) {
    case 'RUNNING':
      return 'listening';
    case 'CATCHING_UP':
      return 'catching-up';
    case 'BACKOFF':
      return 'backoff';
    case 'STARTING':
      return 'starting';
    default:
      return 'stale';
  }
}

const SEVERITY: Record<IngestionState, number> = {
  'not-connected': 0,
  listening: 1,
  'catching-up': 2,
  starting: 3,
  'not-listening': 4,
  backoff: 5,
  stale: 6,
  error: 7,
};

/** Aggregate for the public /health endpoint: the most severe state across accounts. */
export function worstIngestionState(states: readonly IngestionState[]): IngestionState {
  return states.reduce<IngestionState>((worst, state) => (SEVERITY[state] > SEVERITY[worst] ? state : worst), 'not-connected');
}

export type IngestionGapReason = 'CATCHUP_TIME_LIMIT' | 'CATCHUP_COUNT_LIMIT' | 'UPDATE_STATE_LOST' | 'WORKER_STOPPED';

export interface IngestionChatStatus {
  telegramChatId: string;
  displayTitle: string;
  enabled: boolean;
  /** When BucksLink last received any update for this chat. */
  lastReceivedAt?: string;
  /** Telegram timestamp of the newest stored message. */
  lastMessageAt?: string;
}

export interface IngestionGap {
  telegramChatId: string;
  displayTitle: string;
  gapFrom: string;
  gapTo: string;
  reason: IngestionGapReason;
  /** Unknown when Telegram did not say how many messages were skipped. */
  skippedMessages?: number;
}

/** GET /api/telegram/ingestion (VIEWER). */
export interface IngestionStatusResponse {
  state: IngestionState;
  ingestStatus?: string;
  heartbeatAt?: string;
  /** Telegram error code only (e.g. FLOOD_WAIT_30); never a message or secret. */
  errorCode?: string;
  /** Whether the API process itself has TELEGRAM_INGESTION_ENABLED=true (the worker reads the same .env). */
  ingestionEnabled: boolean;
  staleAfterSeconds: number;
  chats: IngestionChatStatus[];
  /** Gaps that ended in the last 7 days, newest first, at most 20. */
  recentGaps: IngestionGap[];
}
