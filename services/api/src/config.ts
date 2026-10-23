import 'dotenv/config';
import { z } from 'zod';

export const DEFAULT_AUTH_SECRET = 'buckslink-dev-auth-secret-do-not-use-in-production-without-env';
export const DEFAULT_TELEGRAM_SESSION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const configurationSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PIPSYNC_MODE: z.enum(['fixture', 'postgres']).default('fixture'),
  API_HOST: z.string().ip().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().url().optional(),
  AUTH_SECRET: z.string().min(16).default(DEFAULT_AUTH_SECRET),
  AUTH_ENFORCED: z.coerce.boolean().default(false),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AUTH_RATE_LIMIT_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  CORS_ALLOWED_ORIGINS: z.string().default('*'),
  TELEGRAM_API_ID: z.coerce.number().int().optional(),
  TELEGRAM_API_HASH: z.string().optional(),
  TELEGRAM_SESSION_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be a 64-character hex string').default(DEFAULT_TELEGRAM_SESSION_KEY),
  TRUST_PROXY: z.coerce.boolean().default(false),
}).superRefine((configuration, context) => {
  if (configuration.PIPSYNC_MODE === 'postgres' && !configuration.DATABASE_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DATABASE_URL'], message: 'DATABASE_URL is required in postgres mode.' });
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

export type ApiConfiguration = z.infer<typeof configurationSchema>;

export function parseConfiguration(environment: Record<string, string | undefined> = process.env): ApiConfiguration {
  return configurationSchema.parse(environment);
}
