import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { TelegramMessageEvent } from '../../../packages/contracts/src/telegram.js';
import type { ObservatoryRepository } from './repository.js';

const fixtureSource = { telegramChatId: '10001', displayTitle: 'Synthetic Gold Signals', enabled: true };

/** Loads only repository-owned synthetic fixtures; it never contacts Telegram. */
export async function loadSyntheticFixtureEvents(repository: ObservatoryRepository): Promise<void> {
  const fixturePath = resolve(process.cwd(), 'tests/fixtures/telegram-events.json');
  const events = JSON.parse(await readFile(fixturePath, 'utf8')) as TelegramMessageEvent[];
  await repository.upsertSource(fixtureSource);
  for (const event of events) await repository.ingest(event);
}
