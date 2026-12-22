/**
 * Milestone 5B ingestion worker entry point (ADR-003). Run with: npm run dev:listener
 *
 * Separate process from the API. OFF by default: exits immediately unless
 * TELEGRAM_INGESTION_ENABLED=true. Requires postgres mode and Telegram API credentials.
 * Logs are content-free JSON lines (event name, workspace ID, counts, error codes).
 */
import { clearTimeout, setTimeout } from 'node:timers';
import { ZodError } from 'zod';
import { parseConfiguration } from '../../api/src/config.js';
import { LivePriceEntryDecider, type EntryDecider } from '../../market-data/src/entry-decider.js';
import { TiingoPriceFeed } from '../../market-data/src/tiingo-price-feed.js';
import { TelegramSessionCrypto } from './crypto-session.js';
import { IngestionWorker } from './ingest-worker.js';
import { PostgresObservatoryRepository } from './postgres-repository.js';
import { GramJsUpdateSource } from './telegram-update-source.js';

/** Reconcile interval: retries, allowlist refresh and heartbeat happen on this tick. */
export const TICK_MS = 10_000;

function log(event: string, fields: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), service: 'telegram-listener', event, ...fields }));
}

async function main(): Promise<void> {
  const configuration = parseConfiguration();

  if (!configuration.TELEGRAM_INGESTION_ENABLED) {
    log('ingest.disabled', { reason: 'TELEGRAM_INGESTION_ENABLED is not true' });
    return;
  }
  if (configuration.PIPSYNC_MODE !== 'postgres' || !configuration.DATABASE_URL) {
    log('ingest.refused', { reason: 'requires PIPSYNC_MODE=postgres' });
    process.exitCode = 1;
    return;
  }
  if (!configuration.TELEGRAM_API_ID || !configuration.TELEGRAM_API_HASH) {
    log('ingest.refused', { reason: 'requires TELEGRAM_API_ID and TELEGRAM_API_HASH' });
    process.exitCode = 1;
    return;
  }

  const apiId = configuration.TELEGRAM_API_ID;
  const apiHash = configuration.TELEGRAM_API_HASH;
  const repository = new PostgresObservatoryRepository(configuration.DATABASE_URL);
  // Optional: a missing key must not stop message ingestion.
  let entryDecider: EntryDecider | undefined;
  if (configuration.PRICE_FEED_ENABLED && configuration.TIINGO_API_KEY) {
    entryDecider = new LivePriceEntryDecider(new TiingoPriceFeed({ apiKey: configuration.TIINGO_API_KEY }), 'tiingo');
    log('prices.enabled', { provider: 'tiingo' });
  } else {
    log('prices.disabled', { reason: configuration.PRICE_FEED_ENABLED ? 'TIINGO_API_KEY is not set' : 'PRICE_FEED_ENABLED is not true' });
  }
  const worker = new IngestionWorker({
    repository,
    sessionCrypto: new TelegramSessionCrypto(configuration.TELEGRAM_SESSION_ENCRYPTION_KEY),
    createUpdateSource: () => new GramJsUpdateSource(apiId, apiHash),
    entryDecider,
    log,
  });

  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loop = async (): Promise<void> => {
    if (stopping) return;
    try {
      await worker.reconcile();
    } catch (error) {
      log('ingest.reconcile_failed', { code: (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown') });
    }
    if (!stopping) timer = setTimeout(() => void loop(), TICK_MS);
  };

  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    log('ingest.stopping');
    await worker.stop().catch(() => {});
    await repository.close().catch(() => {});
    log('ingest.stopped');
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  log('ingest.started', { tickMs: TICK_MS });
  await loop();
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/services/telegram-listener/src/worker.ts')) {
  void main().catch((error: unknown) => {
    log('ingest.startup_failed', { reason: error instanceof ZodError ? 'invalid-configuration' : 'startup-failure' });
    process.exitCode = 1;
  });
}
