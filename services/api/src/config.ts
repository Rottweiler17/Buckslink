import 'dotenv/config';
import { z } from 'zod';

const configurationSchema = z.object({
  PIPSYNC_MODE: z.enum(['fixture', 'postgres']).default('fixture'),
  API_HOST: z.string().ip().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().url().optional()
}).superRefine((configuration, context) => {
  if (configuration.PIPSYNC_MODE === 'postgres' && !configuration.DATABASE_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DATABASE_URL'], message: 'DATABASE_URL is required in postgres mode.' });
  }
});

export type ApiConfiguration = z.infer<typeof configurationSchema>;

export function parseConfiguration(environment: Record<string, string | undefined> = process.env): ApiConfiguration {
  return configurationSchema.parse(environment);
}
