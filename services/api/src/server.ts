import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ZodError, z } from 'zod';
import { parseSignal } from '../../signal-engine/src/parser.js';
import { FixtureObservatoryRepository } from '../../telegram-listener/src/fixture-repository.js';
import { loadSyntheticFixtureEvents } from '../../telegram-listener/src/fixture-loader.js';
import { PostgresObservatoryRepository } from '../../telegram-listener/src/postgres-repository.js';
import type { ObservatoryRepository } from '../../telegram-listener/src/repository.js';
import { parseConfiguration, type ApiConfiguration } from './config.js';

const messageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const sourceInput = z.object({ telegramChatId: z.string().regex(/^-?\d+$/), displayTitle: z.string().trim().min(1).max(256), enabled: z.boolean() }).strict();

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, PUT, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders,
  });
  response.end(JSON.stringify(body));
}

function reportStorageFailure(error: unknown): void {
  // Deliberately do not include database URLs, SQL text, credentials, or message content.
  console.error('BucksLink storage request failed.', error instanceof Error ? error.name : 'unknown-error');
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

export function createObservatoryApi(configuration: ApiConfiguration, repository: ObservatoryRepository): Server {
  return createServer(async (request, response) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', `http://${configuration.API_HOST}`);
    if (url.pathname === '/api/sources' && request.method === 'PUT') {
      try {
        const parsed = sourceInput.safeParse(await readJsonBody(request));
        if (!parsed.success) return json(response, 400, { error: 'invalid source configuration' });
        return json(response, 200, await repository.upsertSource(parsed.data));
      } catch (error) {
        if (error instanceof Error && error.message === 'request-body-too-large') return json(response, 413, { error: 'request body too large' });
        if (error instanceof Error && error.message === 'invalid-json') return json(response, 400, { error: 'invalid source configuration' });
        reportStorageFailure(error);
        return json(response, 503, { error: 'storage unavailable' });
      }
    }
    if (request.method !== 'GET') return json(response, 405, { error: 'method not allowed' });
    if (url.pathname === '/health') {
      try {
        const storageHealthy = await repository.health();
        return json(response, storageHealthy ? 200 : 503, { status: storageHealthy ? 'ok' : 'degraded', mode: configuration.PIPSYNC_MODE, telegram: 'not-connected', storage: storageHealthy ? 'ready' : 'unavailable' });
      } catch (error) {
        reportStorageFailure(error);
        return json(response, 503, { status: 'degraded', mode: configuration.PIPSYNC_MODE, telegram: 'not-connected', storage: 'unavailable' });
      }
    }
    if (url.pathname === '/api/messages') {
      const parsed = messageQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return json(response, 400, { error: 'invalid query parameters' });
      try {
        const messages = await repository.listMessages(parsed.data.limit);
        return json(response, 200, messages.map((message) => ({ ...message, signal: parseSignal(message.content, message.telegramMessageId) })));
      } catch (error) {
        reportStorageFailure(error);
        return json(response, 503, { error: 'storage unavailable' });
      }
    }
    return json(response, 404, { error: 'not found' });
  });
}

export async function createRuntimeRepository(configuration: ApiConfiguration): Promise<ObservatoryRepository> {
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
  server.listen(configuration.API_PORT, configuration.API_HOST, () => console.log(`PipSync read-only API listening on http://${configuration.API_HOST}:${configuration.API_PORT}`));
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/services/api/src/server.ts')) {
  void main().catch((error: unknown) => {
    console.error('PipSync API could not start.', error instanceof ZodError ? 'invalid-configuration' : 'startup-failure');
    process.exitCode = 1;
  });
}
