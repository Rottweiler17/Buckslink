/**
 * Checks that the price feed is fresh enough to use. Asks for a few symbols several times (~50 s).
 *
 *   npm run prices:check                    # age, spread and movement only
 *   npm run prices:check -- --show-prices   # also shows prices on screen, to compare with your broker
 *
 * Uses TIINGO_API_KEY from .env. Saves nothing and never prints the key.
 */
import 'dotenv/config';
import { setTimeout as sleep } from 'node:timers/promises';
import { TiingoPriceFeed } from './tiingo-price-feed.js';

const SYMBOLS = ['EURUSD', 'AUDJPY', 'CHFJPY', 'XAUUSD'];
const ROUNDS = 6;
const INTERVAL_MS = 9_000;

async function main(): Promise<void> {
  const apiKey = process.env.TIINGO_API_KEY?.trim();
  if (!apiKey) {
    console.log('TIINGO_API_KEY is not set in .env.');
    process.exitCode = 1;
    return;
  }
  const showPrices = process.argv.includes('--show-prices');
  const feed = new TiingoPriceFeed({ apiKey, cacheMs: 0 });
  const seen = new Map(SYMBOLS.map((s) => [s, { ages: [] as number[], spreads: [] as number[], stamps: new Set<string>(), problems: new Set<string>(), last: undefined as number | undefined }]));

  for (let round = 0; round < ROUNDS; round += 1) {
    if (round > 0) await sleep(INTERVAL_MS);
    for (const [symbol, result] of await feed.getQuotes(SYMBOLS)) {
      const entry = seen.get(symbol)!;
      if (!result.ok) {
        entry.problems.add(result.ageMs === undefined ? result.reason : `${result.reason} (${Math.round(result.ageMs / 1000)} s old)`);
        continue;
      }
      entry.ages.push(result.quote.ageMs / 1000);
      entry.spreads.push(((result.quote.ask - result.quote.bid) / result.quote.mid) * 10_000);
      entry.stamps.add(result.quote.quotedAt);
      entry.last = result.quote.mid;
    }
  }
  console.table([...seen].map(([symbol, s]) => ({
    symbol,
    'fresh answers': `${s.ages.length}/${ROUNDS}`,
    'oldest (s)': s.ages.length ? Math.max(...s.ages).toFixed(1) : '-',
    'new prices': s.stamps.size,
    'widest spread (0.01%)': s.spreads.length ? Math.max(...s.spreads).toFixed(2) : '-',
    problems: [...s.problems].join(', ') || 'none',
    ...(showPrices ? { 'last mid': s.last ?? '-' } : {}),
  })));
}

void main().catch((error: unknown) => {
  console.log(`Price check failed (${error instanceof Error ? error.name : 'unknown'}).`);
  process.exitCode = 1;
});
