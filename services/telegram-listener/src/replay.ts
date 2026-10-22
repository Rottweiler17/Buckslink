import { FixtureObservatoryRepository } from './fixture-repository.js';
import { loadSyntheticFixtureEvents } from './fixture-loader.js';
import { parseSignal } from '../../signal-engine/src/parser.js';

async function main(): Promise<void> {
  const repository = new FixtureObservatoryRepository();
  await loadSyntheticFixtureEvents(repository);
  const messages = await repository.listMessages(100);
  for (const message of messages) console.log(JSON.stringify({ messageId: message.telegramMessageId, signal: parseSignal(message.content, message.telegramMessageId) }));
}

void main();
