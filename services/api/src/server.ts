import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ZodError, z } from 'zod';
import { parseSignal } from '../../signal-engine/src/parser.js';
import { resolveEntryOrder } from '../../signal-engine/src/entry-resolver.js';
import { DEFAULT_ENTRY_STYLE, ENTRY_STYLES, type EntryStyle } from '../../../packages/contracts/src/signal.js';
import { buildSignalResults } from '../../market-data/src/signal-results.js';
import { TiingoPriceHistory, type PriceHistory } from '../../market-data/src/tiingo-price-history.js';
import type { SignalResultsResponse } from '../../../packages/contracts/src/signal-result.js';
import { DeterministicRiskEvaluator } from '../../risk-engine/src/risk-evaluator.js';
import { DEFAULT_INSTRUMENTS } from '../../risk-engine/src/instruments.js';
import { FixtureObservatoryRepository } from '../../telegram-listener/src/fixture-repository.js';
import { loadSyntheticFixtureEvents } from '../../telegram-listener/src/fixture-loader.js';
import { PostgresObservatoryRepository } from '../../telegram-listener/src/postgres-repository.js';
import { DEFAULT_WORKSPACE_ID, type ObservatoryRepository } from '../../telegram-listener/src/repository.js';
import { reportTelegramFailure, toClientTelegramError } from './telegram-errors.js';
import {
  INGEST_HEARTBEAT_STALE_MS,
  deriveIngestionState,
  worstIngestionState,
  type IngestionState,
  type IngestionStatusResponse,
} from '../../../packages/contracts/src/telegram-ingestion.js';
import type { AuthSession, WorkspaceRole } from '../../../packages/contracts/src/auth.js';
import {
  hasMinimumRole,
  hashPassword,
  InMemoryRateLimiter,
  isDevelopmentUser,
  isWeakOrDevPassword,
  signToken,
  validatePasswordStrength,
  verifyPassword,
  verifyToken,
} from './auth.js';
import { TelegramSessionCrypto } from '../../telegram-listener/src/crypto-session.js';
import {
  type ITelegramClientAdapter,
  type SignInResult,
  GramJsTelegramClientAdapter,
  MockTelegramClientAdapter,
} from '../../telegram-listener/src/telegram-client-adapter.js';
import {
  DEFAULT_AUTH_SECRET,
  DEFAULT_CORS_ALLOWED_ORIGINS,
  DEFAULT_TELEGRAM_SESSION_KEY,
  parseConfiguration,
  type ApiConfiguration,
} from './config.js';

const messageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const resultsQuery = z.object({ days: z.enum(['7', '14', '30']).default('7').transform(Number) });
const signalQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(['OBSERVED', 'ACTIVE', 'MODIFIED', 'CLOSED', 'CANCELLED', 'AMBIGUOUS', 'UNCLASSIFIED', 'SOURCE_DELETED']).optional(),
  instrument: z.string().trim().toUpperCase().optional(),
});
const entryStyleInput = z.object({ telegramChatId: z.string().regex(/^-?\d+$/), entryStyle: z.enum(ENTRY_STYLES as [EntryStyle, ...EntryStyle[]]) }).strict();
const sourceInput = z.object({ telegramChatId: z.string().regex(/^-?\d+$/), displayTitle: z.string().trim().min(1).max(256), enabled: z.boolean() }).strict();

const loginInput = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  workspaceSlug: z.string().optional(),
});

const changePasswordInput = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
}).strict();

const resetPasswordInput = z.object({
  email: z.string().email(),
}).strict();

const sendCodeInput = z.object({
  phoneNumber: z.string().regex(/^\+?[1-9]\d{6,14}$/, 'Invalid phone number format. Expected E.164 (e.g. +1234567890)'),
}).strict();

// Which field is required depends on the flow stage (see the sign-in route):
// PENDING_AUTH needs `code`; REQUIRES_2FA needs `password` (the code was already accepted).
const signInInput = z.object({
  code: z.string().trim().min(1).optional(),
  password: z.string().min(1).optional(),
}).strict();

const cancelableStatuses = new Set(['PENDING_AUTH', 'REQUIRES_2FA', 'ERROR']);

const selectChannelInput = z.object({
  telegramChatId: z.string().regex(/^-?\d{1,20}$/, 'telegramChatId must be a numeric Telegram chat id'),
  selected: z.boolean(),
}).strict();

const simulationInput = z.object({
  instrument: z.string().min(1),
  direction: z.enum(['BUY', 'SELL']),
  entrySpecification: z.object({
    type: z.enum(['MARKET', 'LIMIT', 'STOP', 'RANGE', 'AT_PRICE', 'UNKNOWN']),
    price: z.string().optional(),
    range: z.object({ min: z.string(), max: z.string() }).optional(),
  }),
  stopLoss: z.string().optional(),
  takeProfitLevels: z.array(z.string()).optional(),
  accountConfig: z.object({
    accountId: z.string(),
    currency: z.string().default('USD'),
    balance: z.number().positive(),
    equity: z.number().positive(),
    riskPerTrade: z.object({
      mode: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']),
      value: z.number().positive(),
    }),
    maxRiskPerTradePercent: z.number().positive().default(2.0),
    maxOpenPositions: z.number().int().positive().default(5),
    currentOpenPositionsCount: z.number().int().nonnegative().default(0),
    maxTotalExposureLots: z.number().positive().default(10.0),
    currentTotalExposureLots: z.number().nonnegative().default(0),
    maxDailyLoss: z.object({
      mode: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']),
      value: z.number().positive(),
    }),
    dailyRealizedLoss: z.number().nonnegative().default(0),
    maxAllowedSpreadPips: z.number().positive().default(3.0),
    slippageTolerancePips: z.number().nonnegative().default(1.0),
  }),
  marketContext: z.object({
    currentSpreadPips: z.number().nonnegative().default(1.0),
    estimatedSlippagePips: z.number().nonnegative().optional(),
    currentMarketPrice: z.number().positive().optional(),
  }),
  /** Channel entry style for AT_PRICE entries; defaults to PRICE_RELATIVE. */
  entryStyle: z.enum(ENTRY_STYLES as [EntryStyle, ...EntryStyle[]]).optional(),
});

const riskEvaluator = new DeterministicRiskEvaluator();

function getSecurityAndCorsHeaders(configuration?: Partial<ApiConfiguration>, requestOrigin?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'referrer-policy': 'strict-origin-when-cross-origin',
    'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-workspace-id',
  };

  if (configuration?.NODE_ENV === 'production') {
    headers['strict-transport-security'] = 'max-age=63072000; includeSubDomains; preload';
  }

  const configuredOrigins = parseAllowedOrigins(configuration);
  if (configuredOrigins.includes('*')) {
    headers['access-control-allow-origin'] = '*';
  } else if (requestOrigin && configuredOrigins.includes(requestOrigin)) {
    headers['access-control-allow-origin'] = requestOrigin;
    headers['vary'] = 'Origin';
  } else {
    headers['access-control-allow-origin'] = configuredOrigins[0] || 'null';
  }

  return headers;
}

function parseAllowedOrigins(configuration?: Partial<ApiConfiguration>): string[] {
  const rawOrigins = configuration?.CORS_ALLOWED_ORIGINS || DEFAULT_CORS_ALLOWED_ORIGINS;
  return rawOrigins.split(',').map((o) => o.trim()).filter(Boolean);
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Cross-site request forgery guard for state-changing requests.
 * - A browser always sends `Origin` on cross-origin POST/PUT; it must be an allowed origin.
 *   Server-to-server callers (the dashboard proxy) send no Origin and are unaffected.
 * - A request that carries a body must declare `application/json`, so a cross-site
 *   "simple" request (text/plain or form encoding, no preflight) is never parsed.
 * Returns an error descriptor, or undefined when the request may proceed.
 */
export function checkMutationGuards(
  request: IncomingMessage,
  configuration?: Partial<ApiConfiguration>,
): { status: number; code: string; error: string } | undefined {
  if (!MUTATING_METHODS.has(request.method ?? '')) return undefined;

  const origin = request.headers['origin'];
  if (typeof origin === 'string' && origin.length > 0) {
    const allowed = parseAllowedOrigins(configuration);
    if (!allowed.includes('*') && !allowed.includes(origin)) {
      return { status: 403, code: 'ORIGIN_NOT_ALLOWED', error: 'request origin is not allowed' };
    }
  }

  const contentLength = Number(request.headers['content-length'] ?? '0');
  const hasBody = (Number.isFinite(contentLength) && contentLength > 0) || request.headers['transfer-encoding'] !== undefined;
  if (hasBody) {
    const contentType = String(request.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: 'request body must be application/json' };
    }
  }
  return undefined;
}

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
  configuration?: Partial<ApiConfiguration>,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>,
): void {
  const securityHeaders = getSecurityAndCorsHeaders(configuration, requestOrigin);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...securityHeaders,
    ...(extraHeaders ?? {}),
  });
  response.end(JSON.stringify(body));
}

/** Step 5: the dashboard shows gaps that ended within this window, at most this many. */
const INGESTION_GAP_WINDOW_MS = 7 * 24 * 60 * 60_000;
const INGESTION_GAP_LIMIT = 20;

function reportStorageFailure(error: unknown): void {
  // Deliberately do not include database URLs, SQL text, credentials, or message content.
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
  const name = error instanceof Error ? error.name : 'unknown-error';
  console.error('BucksLink storage request failed.', code ? `${name} (code: ${code})` : name);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16_384) throw new Error('request-body-too-large');
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('invalid-json'); }
}

/** Masks a phone number for display to non-admin roles, keeping only the last 4 digits. */
export function maskPhoneNumber(phoneNumber: string | undefined): string | undefined {
  if (!phoneNumber) return phoneNumber;
  const digits = phoneNumber.replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `+${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

export function extractClientIp(request: IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const first = forwarded.split(',')[0].trim();
      if (first) return first;
    }
  }
  return request.socket.remoteAddress || '127.0.0.1';
}

async function authenticateAndAuthorize(
  request: IncomingMessage,
  response: ServerResponse,
  configuration: ApiConfiguration,
  repository: ObservatoryRepository,
  requiredRole?: WorkspaceRole,
): Promise<{ authorized: boolean; workspaceId?: string; userId?: string; role?: WorkspaceRole }> {
  const origin = request.headers['origin'] as string | undefined;
  const authHeader = request.headers['authorization'];
  const enforceAuth = configuration.AUTH_ENFORCED || Boolean(authHeader);

  if (!enforceAuth) {
    return { authorized: true, workspaceId: DEFAULT_WORKSPACE_ID, role: 'ADMIN' };
  }

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    json(response, 401, { error: 'unauthorized', code: 'MISSING_AUTHORIZATION' }, configuration, origin);
    return { authorized: false };
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const verification = verifyToken(token, configuration.AUTH_SECRET);

  if (!verification.valid || !verification.payload) {
    json(response, 401, { error: 'unauthorized', code: verification.error ?? 'INVALID_TOKEN' }, configuration, origin);
    return { authorized: false };
  }

  const payload = verification.payload;

  // Role is re-read from workspace membership on every request (audit S4), so demotion,
  // removal or deactivation takes effect immediately rather than at token expiry.
  let role: WorkspaceRole = payload.role;

  // Check database session state (revocation, expiry & existence)
  if (repository.getSession) {
    try {
      const dbSession = await repository.getSession(payload.sessionId);
      if (!dbSession || dbSession.revokedAt) {
        json(response, 401, { error: 'unauthorized', code: 'SESSION_REVOKED' }, configuration, origin);
        return { authorized: false };
      }
      if (new Date(dbSession.expiresAt).getTime() <= Date.now()) {
        json(response, 401, { error: 'unauthorized', code: 'SESSION_EXPIRED' }, configuration, origin);
        return { authorized: false };
      }
      if (repository.getWorkspaceRole) {
        const currentRole = await repository.getWorkspaceRole(payload.workspaceId, payload.userId);
        if (!currentRole) {
          json(response, 401, { error: 'unauthorized', code: 'MEMBERSHIP_REVOKED' }, configuration, origin);
          return { authorized: false };
        }
        role = currentRole;
      }
    } catch (err) {
      reportStorageFailure(err);
      json(response, 503, { error: 'storage unavailable' }, configuration, origin);
      return { authorized: false };
    }
  }

  // Check role hierarchy
  if (requiredRole && !hasMinimumRole(role, requiredRole)) {
    json(response, 403, {
      error: 'forbidden',
      code: 'INSUFFICIENT_PERMISSIONS',
      requiredRole,
      currentRole: role,
    }, configuration, origin);
    return { authorized: false };
  }

  return {
    authorized: true,
    workspaceId: payload.workspaceId,
    userId: payload.userId,
    role,
  };
}

export function createObservatoryApi(
  options: Partial<ApiConfiguration>,
  repository: ObservatoryRepository,
  rateLimiterOverride?: InMemoryRateLimiter,
  telegramAdapterOverride?: ITelegramClientAdapter,
  sessionCryptoOverride?: TelegramSessionCrypto,
  priceHistoryOverride?: PriceHistory,
): Server {
  const configuration: ApiConfiguration = {
    NODE_ENV: options.NODE_ENV ?? 'development',
    PIPSYNC_MODE: options.PIPSYNC_MODE ?? 'fixture',
    API_HOST: options.API_HOST ?? '127.0.0.1',
    API_PORT: options.API_PORT ?? 3001,
    DATABASE_URL: options.DATABASE_URL,
    AUTH_SECRET: options.AUTH_SECRET ?? DEFAULT_AUTH_SECRET,
    AUTH_ENFORCED: options.AUTH_ENFORCED ?? true,
    AUTH_RATE_LIMIT_WINDOW_MS: options.AUTH_RATE_LIMIT_WINDOW_MS ?? 60_000,
    AUTH_RATE_LIMIT_MAX_ATTEMPTS: options.AUTH_RATE_LIMIT_MAX_ATTEMPTS ?? 5,
    CORS_ALLOWED_ORIGINS: options.CORS_ALLOWED_ORIGINS ?? DEFAULT_CORS_ALLOWED_ORIGINS,
    TELEGRAM_API_ID: options.TELEGRAM_API_ID,
    TELEGRAM_API_HASH: options.TELEGRAM_API_HASH,
    TELEGRAM_SESSION_ENCRYPTION_KEY: options.TELEGRAM_SESSION_ENCRYPTION_KEY ?? DEFAULT_TELEGRAM_SESSION_KEY,
    TRUST_PROXY: options.TRUST_PROXY ?? false,
    TELEGRAM_INGESTION_ENABLED: options.TELEGRAM_INGESTION_ENABLED ?? false,
    PRICE_FEED_ENABLED: options.PRICE_FEED_ENABLED ?? false,
    TIINGO_API_KEY: options.TIINGO_API_KEY,
  };
  const priceHistory = priceHistoryOverride ?? (
    configuration.PRICE_FEED_ENABLED && configuration.TIINGO_API_KEY ? new TiingoPriceHistory({ apiKey: configuration.TIINGO_API_KEY }) : undefined
  );
  /** Repeated clicks share one calculation. Dropped as soon as it finishes: results are never kept. */
  const resultsInFlight = new Map<string, Promise<SignalResultsResponse>>();
  const loginRateLimiter = rateLimiterOverride ?? new InMemoryRateLimiter();
  const telegramAuthRateLimiter = new InMemoryRateLimiter();
  const telegramSyncRateLimiter = new InMemoryRateLimiter();
  const signInInFlight = new Set<string>();
  const sessionCrypto = sessionCryptoOverride ?? new TelegramSessionCrypto(configuration.TELEGRAM_SESSION_ENCRYPTION_KEY);
  const telegramAdapter = telegramAdapterOverride ?? (
    configuration.PIPSYNC_MODE === 'postgres' && configuration.TELEGRAM_API_ID && configuration.TELEGRAM_API_HASH
      ? new GramJsTelegramClientAdapter(configuration.TELEGRAM_API_ID, configuration.TELEGRAM_API_HASH)
      : new MockTelegramClientAdapter()
  );

  return createServer(async (request, response) => {
    const origin = request.headers['origin'] as string | undefined;
    /** sourceId -> entry style for the workspace (owner decision 2026-12-21). */
    const entryStylesBySource = async (workspaceId: string | undefined): Promise<Map<string, EntryStyle>> => {
      const sources = (await repository.listSources?.(10_000, workspaceId)) ?? [];
      return new Map(sources.map((s) => [s.id, s.entryStyle ?? DEFAULT_ENTRY_STYLE]));
    };
    const aggregateIngestionState = async (): Promise<IngestionState> => {
      if (!repository.listIngestionHealth) return 'not-connected';
      const nowMs = Date.now();
      const rows = await repository.listIngestionHealth();
      return worstIngestionState(rows.map((r) => deriveIngestionState({ connectionStatus: r.connectionStatus, ingestStatus: r.ingestStatus, heartbeatAt: r.ingestHeartbeatAt, nowMs })));
    };
    const send = (status: number, body: unknown, extraHeaders?: Record<string, string>) =>
      json(response, status, body, configuration, origin, extraHeaders);

    if (request.method === 'OPTIONS') {
      const headers = getSecurityAndCorsHeaders(configuration, origin);
      response.writeHead(204, headers);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', `http://${configuration.API_HOST}`);

    const guardFailure = checkMutationGuards(request, configuration);
    if (guardFailure) {
      return send(guardFailure.status, { error: guardFailure.error, code: guardFailure.code });
    }

    // Auth Route: Login
    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      const clientIp = extractClientIp(request, configuration.TRUST_PROXY);
      const rateLimitMax = configuration.AUTH_RATE_LIMIT_MAX_ATTEMPTS;
      const rateLimitWindow = configuration.AUTH_RATE_LIMIT_WINDOW_MS;
      const rateLimitCheck = loginRateLimiter.check(clientIp, rateLimitMax, rateLimitWindow);

      if (!rateLimitCheck.allowed) {
        return send(
          429,
          {
            error: 'too many requests',
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many authentication attempts. Please try again later.',
            retryAfterSeconds: rateLimitCheck.retryAfterSeconds,
          },
          { 'retry-after': String(rateLimitCheck.retryAfterSeconds) },
        );
      }

      try {
        const body = await readJsonBody(request);
        const parsed = loginInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid login request', details: parsed.error.issues });
        }

        // Production Guard: reject development test accounts and weak default passwords fail-closed
        if (configuration?.NODE_ENV === 'production') {
          if (isDevelopmentUser(parsed.data.email) || isWeakOrDevPassword(parsed.data.password)) {
            loginRateLimiter.recordFailure(clientIp, rateLimitWindow);
            return send(403, {
              error: 'forbidden',
              code: 'DEV_CREDENTIALS_DISALLOWED_IN_PRODUCTION',
              message: 'Seeded development user accounts and default passwords are not permitted in production environments.',
            });
          }
        }

        if (!repository.getUserByEmail || !repository.listWorkspacesForUser || !repository.createSession) {
          return send(501, { error: 'authentication not supported by configured repository' });
        }
        const user = await repository.getUserByEmail(parsed.data.email);
        if (!user || !user.isActive) {
          loginRateLimiter.recordFailure(clientIp, rateLimitWindow);
          return send(401, { error: 'invalid credentials', code: 'INVALID_CREDENTIALS' });
        }
        const passwordMatches = verifyPassword(parsed.data.password, user.passwordHash);
        if (!passwordMatches) {
          loginRateLimiter.recordFailure(clientIp, rateLimitWindow);
          return send(401, { error: 'invalid credentials', code: 'INVALID_CREDENTIALS' });
        }
        const memberships = await repository.listWorkspacesForUser(user.id);
        if (memberships.length === 0) {
          loginRateLimiter.recordFailure(clientIp, rateLimitWindow);
          return send(403, { error: 'user has no accessible workspaces', code: 'NO_ACCESSIBLE_WORKSPACES' });
        }
        let target = memberships[0];
        if (parsed.data.workspaceSlug) {
          const found = memberships.find((m) => m.workspace.slug === parsed.data.workspaceSlug);
          if (!found) {
            loginRateLimiter.recordFailure(clientIp, rateLimitWindow);
            return send(403, { error: 'access to requested workspace is forbidden', code: 'WORKSPACE_ACCESS_DENIED' });
          }
          target = found;
        }

        // Reset rate limiter upon successful login
        loginRateLimiter.reset(clientIp);

        const sessionId = randomUUID();
        const nowMs = Date.now();
        const expiresAtMs = nowMs + 24 * 60 * 60 * 1000; // 24 hours
        const session: AuthSession = {
          id: sessionId,
          userId: user.id,
          workspaceId: target.workspace.id,
          role: target.role,
          expiresAt: new Date(expiresAtMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        };
        await repository.createSession(session);

        const token = signToken(
          {
            sessionId,
            userId: user.id,
            workspaceId: target.workspace.id,
            role: target.role,
            issuedAt: nowMs,
            expiresAt: expiresAtMs,
          },
          configuration.AUTH_SECRET,
        );

        // Omit password hash entirely from response
        const userSummary = {
          id: user.id,
          email: user.email,
          fullName: user.fullName,
          isActive: user.isActive,
          createdAt: user.createdAt,
        };
        return send(200, {
          token,
          user: userSummary,
          workspace: target.workspace,
          role: target.role,
          expiresAt: session.expiresAt,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        reportStorageFailure(error);
        return send(500, { error: 'authentication failure' });
      }
    }

    // Auth Route: Change Password
    if (url.pathname === '/api/auth/change-password' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository);
      if (!auth.authorized || !auth.userId || !auth.workspaceId) return;

      if (!repository.getUserWithPasswordById || !repository.updateUserPassword || !repository.revokeAllUserSessions || !repository.createSession) {
        return send(501, { error: 'password change not supported by configured repository' });
      }

      try {
        const body = await readJsonBody(request);
        const parsed = changePasswordInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid password change request', details: parsed.error.issues });
        }

        const strength = validatePasswordStrength(parsed.data.newPassword);
        if (!strength.valid) {
          return send(400, { error: 'invalid password strength', code: 'WEAK_PASSWORD', details: strength.reason });
        }

        if (configuration.NODE_ENV === 'production' && isWeakOrDevPassword(parsed.data.newPassword)) {
          return send(400, {
            error: 'password not permitted',
            code: 'PROHIBITED_DEV_PASSWORD',
            details: 'Known development passwords cannot be used in production.',
          });
        }

        const userWithPw = await repository.getUserWithPasswordById(auth.userId);
        if (!userWithPw || !userWithPw.isActive) {
          return send(404, { error: 'user not found', code: 'USER_NOT_FOUND' });
        }

        const currentMatches = verifyPassword(parsed.data.currentPassword, userWithPw.passwordHash);
        if (!currentMatches) {
          return send(401, { error: 'invalid current password', code: 'INVALID_CURRENT_PASSWORD' });
        }

        // Hash new password securely
        const newHash = hashPassword(parsed.data.newPassword);
        await repository.updateUserPassword(auth.userId, newHash);

        // Immediately revoke all existing sessions for this user across all tokens
        await repository.revokeAllUserSessions(auth.userId);

        // Issue a fresh new session & token
        const sessionId = randomUUID();
        const nowMs = Date.now();
        const expiresAtMs = nowMs + 24 * 60 * 60 * 1000;
        const newSession: AuthSession = {
          id: sessionId,
          userId: auth.userId,
          workspaceId: auth.workspaceId,
          role: auth.role || 'VIEWER',
          expiresAt: new Date(expiresAtMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        };
        await repository.createSession(newSession);

        const freshToken = signToken(
          {
            sessionId,
            userId: auth.userId,
            workspaceId: auth.workspaceId,
            role: auth.role || 'VIEWER',
            issuedAt: nowMs,
            expiresAt: expiresAtMs,
          },
          configuration.AUTH_SECRET,
        );

        return send(200, {
          message: 'password changed successfully',
          token: freshToken,
          expiresAt: newSession.expiresAt,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        reportStorageFailure(error);
        return send(500, { error: 'password change failure' });
      }
    }

    // Auth Route: Reset Password Foundation
    if (url.pathname === '/api/auth/reset-password' && request.method === 'POST') {
      const clientIp = extractClientIp(request, configuration.TRUST_PROXY);
      const rateLimitMax = configuration?.AUTH_RATE_LIMIT_MAX_ATTEMPTS ?? 5;
      const rateLimitWindow = configuration?.AUTH_RATE_LIMIT_WINDOW_MS ?? 60_000;
      const rateLimitCheck = loginRateLimiter.check(
        `reset:${clientIp}`,
        rateLimitMax,
        rateLimitWindow,
      );

      if (!rateLimitCheck.allowed) {
        return send(
          429,
          {
            error: 'too many requests',
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many password reset attempts. Please try again later.',
            retryAfterSeconds: rateLimitCheck.retryAfterSeconds,
          },
          { 'retry-after': String(rateLimitCheck.retryAfterSeconds) },
        );
      }

      try {
        const body = await readJsonBody(request);
        const parsed = resetPasswordInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid password reset request', details: parsed.error.issues });
        }

        // Return uniform response to prevent user enumeration
        return send(200, {
          message: 'If the account exists, password reset instructions have been dispatched.',
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        return send(500, { error: 'password reset request failed' });
      }
    }

    // Auth Route: Logout
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository);
      if (!auth.authorized) return;
      const authHeader = request.headers['authorization'];
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice('Bearer '.length).trim();
        const verification = verifyToken(token, configuration.AUTH_SECRET);
        if (verification.valid && verification.payload && repository.revokeSession) {
          await repository.revokeSession(verification.payload.sessionId);
        }
      }
      return send(200, { success: true, message: 'session revoked' });
    }

    // Auth Route: Current User Context
    if (url.pathname === '/api/auth/me' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository);
      if (!auth.authorized) return;
      if (!auth.userId || !auth.workspaceId) return send(404, { error: 'no signed-in user: authentication is switched off', code: 'AUTH_NOT_ENFORCED' });
      if (!repository.getUserById || !repository.getWorkspace) {
        return send(501, { error: 'identity context not supported by repository' });
      }
      try {
        const user = await repository.getUserById(auth.userId);
        const workspace = await repository.getWorkspace(auth.workspaceId);
        if (!user || !workspace) return send(404, { error: 'identity context not found' });
        return send(200, { user, workspace, role: auth.role });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Tenancy Route: List User Workspaces
    if (url.pathname === '/api/workspaces' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository);
      if (!auth.authorized || !auth.userId) return;
      if (!repository.listWorkspacesForUser) {
        return send(501, { error: 'workspaces not supported by repository' });
      }
      try {
        const list = await repository.listWorkspacesForUser(auth.userId);
        return send(200, list);
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: Get Connection Summary (Viewer role required)
    if (url.pathname === '/api/telegram/connection' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;
      try {
        const conn = await repository.getConnection?.(workspaceId);
        if (!conn) {
          return send(200, {
            workspaceId,
            status: 'DISCONNECTED',
            updatedAt: new Date().toISOString(),
          });
        }
        return send(200, {
          workspaceId: conn.workspaceId,
          status: conn.status,
          // Full number only for ADMIN (who entered it); masked for VIEWER/OPERATOR.
          phoneNumber: auth.role === 'ADMIN' ? conn.phoneNumber : maskPhoneNumber(conn.phoneNumber),
          phoneNumberMasked: auth.role !== 'ADMIN',
          telegramUserId: conn.telegramUserId,
          firstName: conn.firstName,
          username: conn.username,
          flowExpiresAt: conn.flowExpiresAt,
          errorMessage: conn.errorMessage,
          attemptCount: conn.attemptCount ?? 0,
          updatedAt: conn.updatedAt,
        });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: Ingestion status (Viewer role required). Step 5; no message content.
    if (url.pathname === '/api/telegram/ingestion' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;
      try {
        const nowMs = Date.now();
        const conn = await repository.getConnection?.(workspaceId);
        const overview = (await repository.getIngestionOverview?.(workspaceId, { gapsSince: new Date(nowMs - INGESTION_GAP_WINDOW_MS), gapLimit: INGESTION_GAP_LIMIT }))
          ?? { chats: [], recentGaps: [] };
        const connected = conn?.status === 'CONNECTED';
        const body: IngestionStatusResponse = {
          state: deriveIngestionState({ connectionStatus: conn?.status, ingestStatus: conn?.ingestStatus, heartbeatAt: conn?.ingestHeartbeatAt, nowMs }),
          ...(connected && conn?.ingestStatus ? { ingestStatus: conn.ingestStatus } : {}),
          ...(connected && conn?.ingestHeartbeatAt ? { heartbeatAt: conn.ingestHeartbeatAt } : {}),
          ...(connected && conn?.ingestErrorCode ? { errorCode: conn.ingestErrorCode } : {}),
          ingestionEnabled: configuration.TELEGRAM_INGESTION_ENABLED,
          staleAfterSeconds: INGEST_HEARTBEAT_STALE_MS / 1000,
          chats: overview.chats,
          recentGaps: overview.recentGaps,
        };
        return send(200, body);
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: Send Phone Code (Admin role required)
    if (url.pathname === '/api/telegram/auth/send-code' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;
      const clientIp = extractClientIp(request, configuration.TRUST_PROXY);

      const windowMs = 60 * 60_000; // 60 minutes
      const maxAttempts = 3;
      const wsKey = `tg_auth:ws:${workspaceId}`;
      const ipKey = `tg_auth:ip:${clientIp}`;

      const wsCheck = telegramAuthRateLimiter.check(wsKey, maxAttempts, windowMs);
      if (!wsCheck.allowed) {
        return send(
          429,
          {
            error: 'too many requests',
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many Telegram authorization requests for this workspace. Please try again later.',
            retryAfterSeconds: wsCheck.retryAfterSeconds,
          },
          { 'retry-after': String(wsCheck.retryAfterSeconds) },
        );
      }

      const ipCheck = telegramAuthRateLimiter.check(ipKey, maxAttempts, windowMs);
      if (!ipCheck.allowed) {
        return send(
          429,
          {
            error: 'too many requests',
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many Telegram authorization requests from this IP address. Please try again later.',
            retryAfterSeconds: ipCheck.retryAfterSeconds,
          },
          { 'retry-after': String(ipCheck.retryAfterSeconds) },
        );
      }

      try {
        const body = await readJsonBody(request);
        const parsed = sendCodeInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid send code request', details: parsed.error.issues });
        }

        // Never start a new login over a connected account: upsertConnection would replace the
        // stored session without logging it out. Checked before the attempt is recorded.
        const existingConn = await repository.getConnection?.(workspaceId);
        if (existingConn && (existingConn.status === 'CONNECTED' || existingConn.sessionEncrypted)) {
          return send(409, {
            error: 'already connected',
            code: 'ALREADY_CONNECTED',
            message: 'A Telegram account is already connected to this workspace. Disconnect it before connecting another.',
          });
        }

        // Synchronously record attempt on both workspace and IP keys before calling adapter
        telegramAuthRateLimiter.recordFailure(wsKey, windowMs);
        telegramAuthRateLimiter.recordFailure(ipKey, windowMs);

        const { phoneNumber } = parsed.data;
        const codeResult = await telegramAdapter.sendCode(phoneNumber);
        const flowExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
        const flowStatePayload = JSON.stringify({
          phoneNumber,
          phoneCodeHash: codeResult.phoneCodeHash,
          sessionString: codeResult.sessionString,
        });
        const flowStateEncrypted = sessionCrypto.encrypt(flowStatePayload, workspaceId);

        await repository.upsertConnection?.({
          workspaceId,
          phoneNumber,
          status: 'PENDING_AUTH',
          flowStateEncrypted,
          flowExpiresAt,
          attemptCount: 0,
        });

        return send(200, {
          status: 'PENDING_AUTH',
          phoneNumber,
          flowExpiresAt,
          message: 'Confirmation code sent via Telegram.',
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        reportTelegramFailure('send-code', error);
        const mapped = toClientTelegramError(error);
        return send(mapped.status, { error: 'telegram send code failure', code: mapped.code, message: mapped.message });
      }
    }

    // Telegram Route: Sign In with Code / 2FA (Admin role required)
    if (url.pathname === '/api/telegram/auth/sign-in' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      // One sign-in at a time per workspace (audit S6): the attempt cap is checked before the
      // Telegram call, so concurrent requests could otherwise each pass the check.
      // Single-process guard, consistent with the documented single-instance deployment.
      if (signInInFlight.has(workspaceId)) {
        return send(409, {
          error: 'sign-in in progress',
          code: 'SIGN_IN_IN_PROGRESS',
          message: 'Another verification attempt is still being processed. Wait for it to finish.',
        });
      }
      signInInFlight.add(workspaceId);

      try {
        const body = await readJsonBody(request);
        const parsed = signInInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid sign in request', details: parsed.error.issues });
        }

        const conn = await repository.getConnection?.(workspaceId);
        if (
          !conn ||
          (conn.status !== 'PENDING_AUTH' && conn.status !== 'REQUIRES_2FA') ||
          !conn.flowStateEncrypted ||
          !conn.flowExpiresAt ||
          (conn.attemptCount ?? 0) >= 5
        ) {
          return send(400, {
            error: 'invalid authentication state',
            code: 'NO_PENDING_AUTH',
            message: 'No active login flow or flow has been invalidated. Please request a new confirmation code.',
          });
        }

        if (new Date(conn.flowExpiresAt).getTime() < Date.now()) {
          await repository.upsertConnection?.({
            ...conn,
            status: 'ERROR',
            flowStateEncrypted: undefined,
            errorMessage: 'Confirmation code expired. Please request a new one.',
          });
          return send(400, {
            error: 'authentication expired',
            code: 'FLOW_EXPIRED',
            message: 'Confirmation code expired. Please request a new code.',
          });
        }

        // Route by stage, not by which fields the client happened to send. A missing field is a
        // client error, not a guess, so it does not consume a verification attempt.
        const awaitingPassword = conn.status === 'REQUIRES_2FA';
        if (!awaitingPassword && !parsed.data.code) {
          return send(400, {
            error: 'confirmation code required',
            code: 'CODE_REQUIRED',
            message: 'Enter the confirmation code sent to your Telegram app.',
          });
        }
        if (awaitingPassword && !parsed.data.password) {
          return send(400, {
            error: 'two-step verification password required',
            code: 'PASSWORD_REQUIRED',
            message: 'Enter your Telegram two-step verification password.',
          });
        }

        const decryptedFlow = sessionCrypto.decrypt(conn.flowStateEncrypted, workspaceId);
        const flowState = JSON.parse(decryptedFlow) as {
          phoneNumber: string;
          phoneCodeHash: string;
          sessionString: string;
        };

        let result: SignInResult;
        try {
          result = await telegramAdapter.signIn({
            phoneNumber: flowState.phoneNumber,
            phoneCodeHash: flowState.phoneCodeHash,
            sessionString: flowState.sessionString,
            // The code is only sent at the code stage; the password only at the 2FA stage.
            code: awaitingPassword ? '' : (parsed.data.code ?? ''),
            password: awaitingPassword ? parsed.data.password : undefined,
          });
        } catch (adapterErr: unknown) {
          const attemptResult = await repository.incrementConnectionAttempts?.(workspaceId, 5);
          const attemptCount = attemptResult?.attemptCount ?? ((conn.attemptCount ?? 0) + 1);
          const invalidated = attemptResult?.invalidated ?? (attemptCount >= 5);
          reportTelegramFailure('sign-in', adapterErr);
          const mapped = toClientTelegramError(adapterErr);

          if (invalidated) {
            return send(400, {
              error: 'too many attempts',
              code: 'FLOW_INVALIDATED',
              message: 'Maximum verification attempts exceeded (5/5). Authentication flow has been invalidated. Please request a new confirmation code.',
              attemptsRemaining: 0,
            });
          }

          return send(mapped.status, {
            error: 'telegram authentication failure',
            code: mapped.code,
            message: mapped.message,
            attemptsRemaining: Math.max(0, 5 - attemptCount),
          });
        }

        if ('requires2FA' in result && result.requires2FA) {
          const updatedFlowPayload = JSON.stringify({
            ...flowState,
            sessionString: result.sessionString,
          });
          const updatedFlowEncrypted = sessionCrypto.encrypt(updatedFlowPayload, workspaceId);
          await repository.upsertConnection?.({
            ...conn,
            status: 'REQUIRES_2FA',
            flowStateEncrypted: updatedFlowEncrypted,
          });
          return send(200, {
            status: 'REQUIRES_2FA',
            requiresPassword: true,
            message: 'Two-step verification password is required.',
          });
        }

        if ('user' in result) {
          const sessionEncrypted = sessionCrypto.encrypt(result.sessionString, workspaceId);
          const savedConn = await repository.upsertConnection?.({
            workspaceId,
            phoneNumber: flowState.phoneNumber,
            telegramUserId: result.user.id,
            firstName: result.user.firstName,
            username: result.user.username,
            sessionEncrypted,
            status: 'CONNECTED',
            flowStateEncrypted: undefined,
            flowExpiresAt: undefined,
            errorMessage: undefined,
            attemptCount: 0,
          });

          return send(200, {
            status: 'CONNECTED',
            connection: savedConn ? {
              workspaceId: savedConn.workspaceId,
              status: savedConn.status,
              phoneNumber: savedConn.phoneNumber,
              telegramUserId: savedConn.telegramUserId,
              firstName: savedConn.firstName,
              username: savedConn.username,
              updatedAt: savedConn.updatedAt,
            } : undefined,
            message: 'Telegram account successfully connected.',
          });
        }

        return send(500, { error: 'unexpected authentication response', code: 'SIGN_IN_FAILED' });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        // Storage, decryption or state errors. Never echo their text.
        reportStorageFailure(error);
        return send(500, { error: 'sign-in failed', code: 'SIGN_IN_FAILED', message: 'The sign-in could not be completed. Please request a new code.' });
      } finally {
        signInInFlight.delete(workspaceId);
      }
    }

    // Telegram Route: Cancel a pending login flow (Admin role required).
    // Wipes the encrypted flow state server-side. Never touches a CONNECTED account; use disconnect.
    // The send-code rate limiter is intentionally not reset.
    if (url.pathname === '/api/telegram/auth/cancel' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      try {
        const conn = await repository.getConnection?.(workspaceId);
        if (!conn) {
          return send(200, { status: 'DISCONNECTED', message: 'No pending Telegram login to cancel.' });
        }
        if (!cancelableStatuses.has(conn.status) || conn.sessionEncrypted) {
          return send(409, {
            error: 'not cancelable',
            code: 'NOT_PENDING',
            message: 'There is no pending login to cancel. Use disconnect for a connected account.',
          });
        }
        await repository.deleteConnection?.(workspaceId);
        return send(200, { status: 'DISCONNECTED', message: 'Telegram login cancelled.' });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: Disconnect (Admin role required)
    if (url.pathname === '/api/telegram/connection/disconnect' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      try {
        const conn = await repository.getConnection?.(workspaceId);
        if (conn?.sessionEncrypted) {
          try {
            const sessionString = sessionCrypto.decrypt(conn.sessionEncrypted, workspaceId);
            await telegramAdapter.disconnect(sessionString);
          } catch {
            // Best effort remote disconnect
          }
        }
        let cleanup = { channelsRemoved: 0, sourcesDisabled: 0 };
        if (repository.disconnectTelegram) {
          cleanup = await repository.disconnectTelegram(workspaceId);
        } else {
          await repository.deleteConnection?.(workspaceId);
        }
        return send(200, {
          status: 'DISCONNECTED',
          message: 'Telegram account disconnected.',
          channelsRemoved: cleanup.channelsRemoved,
          sourcesDisabled: cleanup.sourcesDisabled,
        });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: List Discovered Channels (Viewer role required)
    if (url.pathname === '/api/telegram/channels' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      try {
        const conn = await repository.getConnection?.(workspaceId);
        const channels = (await repository.listDiscoveredChannels?.(workspaceId)) ?? [];
        return send(200, {
          channels,
          total: channels.length,
          hasConnection: conn?.status === 'CONNECTED',
          connectionStatus: conn?.status,
        });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Telegram Route: Synchronize Channel Directory (Admin role required)
    if (url.pathname === '/api/telegram/channels/sync' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      const rateLimitCheck = telegramSyncRateLimiter.check(`tg_sync:${workspaceId}`, 1, 60_000);
      if (!rateLimitCheck.allowed) {
        return send(
          429,
          {
            error: 'too many requests',
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Channel directory sync is limited to once per 60 seconds.',
            retryAfterSeconds: rateLimitCheck.retryAfterSeconds,
          },
          { 'retry-after': String(rateLimitCheck.retryAfterSeconds) },
        );
      }
      telegramSyncRateLimiter.recordFailure(`tg_sync:${workspaceId}`, 60_000);

      try {
        const conn = await repository.getConnection?.(workspaceId);
        if (!conn || conn.status !== 'CONNECTED' || !conn.sessionEncrypted) {
          return send(400, {
            error: 'not connected',
            code: 'TELEGRAM_NOT_CONNECTED',
            message: 'Connect a Telegram account before discovering channels.',
          });
        }

        const sessionString = sessionCrypto.decrypt(conn.sessionEncrypted, workspaceId);
        const discovery = await telegramAdapter.getDialogs(sessionString);

        const mapped = discovery.dialogs.map((d) => ({
          telegramChatId: d.chatId,
          title: d.title,
          chatType: d.chatType,
          username: d.username,
          isCreator: d.isCreator,
          isAdmin: d.isAdmin,
          canSendMessages: d.canSendMessages,
          participantsCount: d.participantsCount,
        }));

        const saved = (await repository.saveDiscoveredChannels?.(workspaceId, mapped)) ?? [];
        return send(200, {
          syncedCount: saved.length,
          channels: saved,
          truncated: discovery.truncated,
          ...(discovery.totalDialogs !== undefined ? { totalDialogs: discovery.totalDialogs } : {}),
        });
      } catch (error: unknown) {
        reportTelegramFailure('channel sync', error);
        const mapped = toClientTelegramError(error);
        return send(mapped.status, { error: 'channel sync failure', code: mapped.code, message: mapped.message });
      }
    }

    // Telegram Route: Select / Deselect Channel (Admin role required)
    if (url.pathname === '/api/telegram/channels/select' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;

      try {
        const body = await readJsonBody(request);
        const parsed = selectChannelInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid channel selection request', details: parsed.error.issues });
        }

        const updated = await repository.selectChannel?.(
          workspaceId,
          parsed.data.telegramChatId,
          parsed.data.selected
        );

        if (!updated) {
          return send(404, { error: 'channel not found' });
        }

        return send(200, {
          channel: updated,
          sourceCreated: parsed.data.selected,
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        if (error instanceof Error && error.message.startsWith('Channel with telegramChatId')) {
          return send(404, { error: 'channel not found', code: 'CHANNEL_NOT_FOUND', message: 'That channel is not in the discovered directory. Sync channels first.' });
        }
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Sources Route: List Sources (Viewer Role Required)
    if (url.pathname === '/api/sources' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const workspaceId = auth.workspaceId ?? DEFAULT_WORKSPACE_ID;
      try {
        const sources = (await repository.listSources?.(100, workspaceId)) ?? [];
        return send(200, sources);
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Sources Route: per-channel entry style (Admin). Interpretation only; nothing places orders.
    if (url.pathname === '/api/sources/entry-style' && request.method === 'PUT') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      try {
        const parsed = entryStyleInput.safeParse(await readJsonBody(request));
        if (!parsed.success) return send(400, { error: 'invalid entry style', code: 'INVALID_ENTRY_STYLE' });
        if (!repository.setSourceEntryStyle) return send(501, { error: 'entry styles not supported by this storage' });
        const updated = await repository.setSourceEntryStyle(auth.workspaceId ?? DEFAULT_WORKSPACE_ID, parsed.data.telegramChatId, parsed.data.entryStyle);
        if (!updated) return send(404, { error: 'source not found', code: 'SOURCE_NOT_FOUND' });
        return send(200, updated);
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid entry style', code: 'INVALID_ENTRY_STYLE' });
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Sources Route: Admin Role Required & Workspace Isolated
    if (url.pathname === '/api/sources' && request.method === 'PUT') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'ADMIN');
      if (!auth.authorized) return;
      try {
        const parsed = sourceInput.safeParse(await readJsonBody(request));
        if (!parsed.success) return send(400, { error: 'invalid source configuration' });
        return send(200, await repository.upsertSource(parsed.data, auth.workspaceId));
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid source configuration' });
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Simulation Evaluate: Operator Role Required
    if (url.pathname === '/api/simulation/evaluate' && request.method === 'POST') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'OPERATOR');
      if (!auth.authorized) return;
      try {
        const body = await readJsonBody(request);
        const parsed = simulationInput.safeParse(body);
        if (!parsed.success) {
          return send(400, { error: 'invalid simulation request', details: parsed.error.issues });
        }
        const { entryStyle, ...evaluation } = parsed.data;
        const entryResolution = resolveEntryOrder({
          direction: evaluation.direction,
          entry: evaluation.entrySpecification,
          style: entryStyle,
          currentPrice: evaluation.marketContext.currentMarketPrice,
        });
        if (evaluation.entrySpecification.type === 'AT_PRICE' || (evaluation.entrySpecification.type === 'UNKNOWN' && evaluation.entrySpecification.price)) {
          // Size the hypothetical position at the price the channel rule implies. Without a current
          // price the rule cannot be resolved, so the stated price is used and the result says so.
          const resolvedType = entryResolution.orderType === 'UNRESOLVED' ? 'AT_PRICE' : entryResolution.orderType;
          evaluation.entrySpecification = {
            type: resolvedType as typeof evaluation.entrySpecification.type,
            price: entryResolution.price ?? evaluation.entrySpecification.price,
          };
        }
        const result = riskEvaluator.evaluate(evaluation);
        return send(200, { ...result, entryResolution });
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return send(413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return send(400, { error: 'invalid json in request body' });
        return send(500, { error: 'simulation calculation failure' });
      }
    }

    if (request.method !== 'GET') return send(405, { error: 'method not allowed' });

    // Health Route: Public (unauthenticated monitoring)
    if (url.pathname === '/health') {
      try {
        const storageHealthy = await repository.health();
        // Step 5: aggregate ingestion state across accounts (public: a single word, no IDs or counts).
        const telegram = storageHealthy ? await aggregateIngestionState() : 'unknown';
        return send(storageHealthy ? 200 : 503, { status: storageHealthy ? 'ok' : 'degraded', mode: configuration.PIPSYNC_MODE, telegram, storage: storageHealthy ? 'ready' : 'unavailable' });
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { status: 'degraded', mode: configuration.PIPSYNC_MODE, telegram: 'unknown', storage: 'unavailable' });
      }
    }

    // Simulation Instruments: Viewer Role Required
    if (url.pathname === '/api/simulation/instruments') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      return send(200, DEFAULT_INSTRUMENTS);
    }

    // Messages Route: Viewer Role Required & Tenant Isolated
    if (url.pathname === '/api/messages') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const parsed = messageQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return send(400, { error: 'invalid query parameters' });
      try {
        const messages = await repository.listMessages(parsed.data.limit, auth.workspaceId);
        const styles = await entryStylesBySource(auth.workspaceId);
        return send(200, messages.map((message) => {
          const signal = parseSignal(message.content, message.telegramMessageId);
          // Rule in words only: LIMIT or MARKET is worked out on demand (/api/signals/results), never here.
          const entryResolution = signal.direction
            ? resolveEntryOrder({ direction: signal.direction, entry: signal.entry, style: styles.get(message.sourceId) })
            : undefined;
          return { ...message, signal, ...(entryResolution ? { entryResolution } : {}) };
        }));
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Signals Route: Viewer Role Required & Tenant Isolated
    if (url.pathname === '/api/signals') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const parsed = signalQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return send(400, { error: 'invalid query parameters' });
      try {
        let signals = await repository.listSignals(parsed.data.limit, auth.workspaceId);
        if (parsed.data.status) {
          signals = signals.filter((s) => s.lifecycleStatus === parsed.data.status);
        }
        if (parsed.data.instrument) {
          signals = signals.filter((s) => s.instrument === parsed.data.instrument);
        }
        const styles = await entryStylesBySource(auth.workspaceId);
        return send(200, signals.map((signal) => ({
          ...signal,
          entryResolution: resolveEntryOrder({ direction: signal.direction, entry: signal.entrySpecification, style: styles.get(signal.sourceId) }),
        })));
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Hypothetical results, worked out on demand from price history. Nothing is saved.
    if (url.pathname === '/api/signals/results' && request.method === 'GET') {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const parsed = resultsQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return send(400, { error: 'invalid query parameters' });
      if (!priceHistory) return send(409, { error: 'the price feed is switched off', code: 'PRICE_FEED_DISABLED' });
      const key = `${auth.workspaceId}:${parsed.data.days}`;
      try {
        let work = resultsInFlight.get(key);
        if (!work) {
          work = (async () => buildSignalResults({
            signals: await repository.listSignals(500, auth.workspaceId),
            sources: (await repository.listSources?.(10_000, auth.workspaceId)) ?? [],
            history: priceHistory,
            days: parsed.data.days,
          }))().finally(() => resultsInFlight.delete(key));
          resultsInFlight.set(key, work);
        }
        return send(200, await work);
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    // Single Signal Route: Viewer Role Required & Tenant Isolated
    if (url.pathname.startsWith('/api/signals/')) {
      const auth = await authenticateAndAuthorize(request, response, configuration, repository, 'VIEWER');
      if (!auth.authorized) return;
      const id = url.pathname.slice('/api/signals/'.length);
      if (!id) return send(400, { error: 'missing signal id' });
      try {
        const signal = await repository.getSignal(id, auth.workspaceId);
        if (!signal) return send(404, { error: 'signal not found' });
        return send(200, signal);
      } catch (error) {
        reportStorageFailure(error);
        return send(503, { error: 'storage unavailable' });
      }
    }

    return send(404, { error: 'not found' });
  });
}

export async function createRuntimeRepository(configuration: Partial<ApiConfiguration>): Promise<ObservatoryRepository> {
  if (configuration.PIPSYNC_MODE === 'postgres') return new PostgresObservatoryRepository(configuration.DATABASE_URL!);
  const repository = new FixtureObservatoryRepository();
  await loadSyntheticFixtureEvents(repository);
  return repository;
}

async function main(): Promise<void> {
  const configuration = parseConfiguration();
  const repository = await createRuntimeRepository(configuration);
  const server = createObservatoryApi(configuration, repository);
  const shutdown = (): void => { server.close(() => { void repository.close().finally(() => process.exit(0)); }); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (!configuration.AUTH_ENFORCED) {
    console.warn('WARNING: AUTH_ENFORCED=false. Unauthenticated requests are treated as workspace ADMIN (fixture mode only).');
  }
  server.listen(configuration.API_PORT, configuration.API_HOST, () => console.log(`BucksLink API listening on http://${configuration.API_HOST}:${configuration.API_PORT} (mode: ${configuration.PIPSYNC_MODE}, auth enforced: ${configuration.AUTH_ENFORCED})`));
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/services/api/src/server.ts')) {
  void main().catch((error: unknown) => {
    console.error('PipSync API could not start.', error instanceof ZodError ? 'invalid-configuration' : 'startup-failure');
    process.exitCode = 1;
  });
}
