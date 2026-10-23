import 'dotenv/config';
import { FixtureObservatoryRepository } from './fixture-repository.js';
import { PostgresObservatoryRepository } from './postgres-repository.js';
import { loadSyntheticFixtureEvents } from './fixture-loader.js';
import type { ObservatoryRepository } from './repository.js';

async function main(): Promise<void> {
  const isPostgres = process.env.PIPSYNC_MODE === 'postgres' && Boolean(process.env.DATABASE_URL);
  const repository: ObservatoryRepository = isPostgres
    ? new PostgresObservatoryRepository(process.env.DATABASE_URL!)
    : new FixtureObservatoryRepository();

  try {
    await loadSyntheticFixtureEvents(repository);
    const signals = await repository.listSignals(100);
    console.log(`Replayed and resolved ${signals.length} structured signal observations.`);
    for (const signal of signals) {
      console.log(JSON.stringify({
        signalId: signal.id,
        rootMessageId: signal.rootTelegramMessageId,
        instrument: signal.instrument,
        direction: signal.direction,
        status: signal.lifecycleStatus,
        version: signal.version,
        revisionsCount: signal.revisions?.length ?? 0,
        relatedMessages: signal.relatedMessageIds,
      }));
    }
  } finally {
    await repository.close();
  }
}

void main();

