import 'dotenv/config';
import { z } from 'zod';

export const DEFAULT_AUTH_SECRET = 'buckslink-dev-auth-secret-do-not-use-in-production-without-env';
export const DEFAULT_TELEGRAM_SESSION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export const DEFAULT_CORS_ALLOWED_ORIGINS = 'http://localhost:3000,http://127.0.0.1:3000';
export const MIN_POSTGRES_AUTH_SECRET_LENGTH = 32;

/**
 * Strict environment boolean. `z.coerce.boolean()` uses `Boolean(string)`, which turns the
 * string "false" into `true`; this accepts only explicit true/false spellings and rejects anything else.
 */
const envBoolean = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value, context): boolean => {
      if (value === undefined || value === '') return defaultValue;
      if (typeof value === 'boolean') return value;
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off'].includes(normalized)) return false;
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected a boolean value: true/false, 1/0, yes/no or on/off.' });
      return z.NEVER;
    });

const configurationSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PIPSYNC_MODE: z.enum(['fixture', 'postgres']).default('fixture'),
  API_HOST: z.string().ip().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().url().optional(),
  AUTH_SECRET: z.string().min(16).default(DEFAULT_AUTH_SECRET),
  // Fail closed: authentication is required unless explicitly disabled (fixture mode only).
  AUTH_ENFORCED: envBoolean(true),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AUTH_RATE_LIMIT_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  // Only the local dashboard origins by default; '*' must be configured explicitly.
  CORS_ALLOWED_ORIGINS: z.string().default(DEFAULT_CORS_ALLOWED_ORIGINS),
  TELEGRAM_API_ID: z.coerce.number().int().optional(),
  TELEGRAM_API_HASH: z.string().optional(),
  TELEGRAM_SESSION_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be a 64-character hex string').default(DEFAULT_TELEGRAM_SESSION_KEY),
  TRUST_PROXY: envBoolean(false),
  // Milestone 5B kill switch (ADR-003 §6): the ingestion worker exits immediately unless this is true.
  TELEGRAM_INGESTION_ENABLED: envBoolean(false),
  // On-demand signal results and LIMIT/MARKET, worked out by the API and never saved. Off by default.
  PRICE_FEED_ENABLED: envBoolean(false),
  TIINGO_API_KEY: z.string().trim().optional(),
}).superRefine((configuration, context) => {
  if (configuration.PIPSYNC_MODE === 'postgres' && !configuration.DATABASE_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DATABASE_URL'], message: 'DATABASE_URL is required in postgres mode.' });
  }
  // Postgres mode holds real data (and may hold a real Telegram session): require authentication
  // and a private signing secret. Anonymous access is only allowed for synthetic fixture mode.
  if (configuration.PIPSYNC_MODE === 'postgres') {
    if (!configuration.AUTH_ENFORCED) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AUTH_ENFORCED'],
        message: 'AUTH_ENFORCED cannot be disabled in postgres mode.',
      });
    }
    if (configuration.AUTH_SECRET === DEFAULT_AUTH_SECRET || configuration.AUTH_SECRET.length < MIN_POSTGRES_AUTH_SECRET_LENGTH) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AUTH_SECRET'],
        message: `A private AUTH_SECRET of at least ${MIN_POSTGRES_AUTH_SECRET_LENGTH} characters is required in postgres mode.`,
      });
    }
  }
  if (configuration.NODE_ENV === 'production') {
    if (configuration.AUTH_SECRET === DEFAULT_AUTH_SECRET) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AUTH_SECRET'],
        message: 'Default development AUTH_SECRET cannot be used in production mode.',
      });
    }
    if (!configuration.AUTH_ENFORCED) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AUTH_ENFORCED'],
        message: 'AUTH_ENFORCED must be enabled in production mode.',
      });
    }
    if (configuration.TELEGRAM_SESSION_ENCRYPTION_KEY === DEFAULT_TELEGRAM_SESSION_KEY) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TELEGRAM_SESSION_ENCRYPTION_KEY'],
        message: 'Default development TELEGRAM_SESSION_ENCRYPTION_KEY cannot be used in production mode.',
      });
    }
  }
});

export type ApiConfiguration = z.output<typeof configurationSchema>;

export function parseConfiguration(environment: Record<string, string | undefined> = process.env): ApiConfiguration {
  return configurationSchema.parse(environment);
}
