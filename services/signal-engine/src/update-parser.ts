/**
 * Reads follow-up messages: stop-loss and take-profit changes, breakeven, closes, cancels and hits.
 * Deterministic patterns only. Advice about later ("move SL to entry after TP1"), possibilities
 * ("we may close") and negations ("do not close") are not instructions for now, so they are skipped.
 */
import type { SignalAction, TargetChange } from '../../../packages/contracts/src/signal.js';

export interface ParsedAction { action: SignalAction; span: string }

/** A lone digit is a target number ("update TP1"), never a price. */
const price = '(\\d{2,}(?:\\.\\d+)?|\\d\\.\\d+)\\b(?![\\d.]*\\s*(?:PIPS?|POINTS?|PTS|HIT|REACHED|%))';
const stopWord = '(?:SL|S/L|STOP\\s*-?\\s*LOSS|STOP)';
const targetWord = '(?:TP|T/P|TAKE\\s*-?\\s*PROFIT|TARGET)S?';
const changeVerb = '(?:MOVE|MOVING|UPDATE|UPDATED|CHANGE|SHIFT|ADJUST|MODIFY|SET|PUT|BRING|TRAIL|RAISE|LOWER|NEW)';
const between = '(?:\\s+(?:THE|YOUR|MY|OUR|ALL|[A-Z]{6}|GOLD|SILVER))*\\s+';
/** What may sit between "SL" and its new price. At least one of these words marks it as a change. */
const changeWords = '(?:\\s*(?:IS|NOW|MOVED|CHANGED|UPDATED|SHIFTED|ADJUSTED|SET|UP|DOWN|TO|AT|@|:|=)(?=[\\s\\d@:=]))';
const targetNumber = '(?:[- ]?([1-9])\\b(?!\\.\\d))?';
const entryLevel = '(?:BREAK\\s*-?\\s*EVEN|BE|B/E|ENTRY|COST)\\b';

const patterns = {
  breakeven: [
    new RegExp(`\\b(?:${changeVerb}${between})?${stopWord}(?:${changeWords})*\\s*${entryLevel}`, 'gi'),
    /(?<!\b(?:AT|HIT|IN)\s+)\bBREAK\s*-?\s*EVEN\b|\bBE\s+NOW\b/gi,
  ],
  stop: [
    new RegExp(`\\b${changeVerb}${between}${stopWord}(?:${changeWords})*\\s*${price}`, 'gi'),
    new RegExp(`\\b${stopWord}(?:${changeWords})+\\s*${price}`, 'gi'),
  ],
  target: [
    new RegExp(`\\b${changeVerb}${between}${targetWord}${targetNumber}(?:${changeWords})*\\s*${price}`, 'gi'),
    new RegExp(`\\b${targetWord}${targetNumber}(?:${changeWords})*\\s*(?:NOW|MOVED|CHANGED|UPDATED|SHIFTED|ADJUSTED|TO)(?:${changeWords})*\\s*${price}`, 'gi'),
  ],
  partial: [/\b(?:PARTIAL\s+CLOSE|CLOSE\s+(?:SOME\s+)?PARTIALS?|(?:TAKE|SECURE|BOOK)\s+(?:SOME\s+)?PARTIALS?|CLOSE\s+HALF|CLOSE\s+(\d+)\s*%|TAKE\s+(?:HALF|(\d+)\s*%\s+PROFIT))/gi],
  closed: [/^[ \t]*(?:(?:TRADE|POSITION|SIGNAL|GOLD|SILVER|[A-Z]{6})\s+)?CLOSED\s+(?:AT|@|HERE|MANUALLY|IN\s+PROFIT)/gim],
  cancel: [
    /\b(?:CANCEL|DELETE|REMOVE)\s+(?:(?:THE|THIS|THAT|ALL|YOUR|MY|OUR|PENDING|LIMIT|STOP|BUY|SELL|GOLD|SILVER|[A-Z]{6})\s+)*(?:ORDERS?|SIGNALS?|TRADES?|SETUPS?|LIMITS?|PENDINGS?)\b/gi,
    // "Cancel", "cancel this now", but not "cancel our meeting".
    /\bCANCEL\b(?=\s*(?:$|[!.,\n]|(?:THIS|IT|NOW|PENDING|BUY|SELL|ALL)\b))/gi,
  ],
  hit: [
    /\bALL\s+(?:TPS?|TARGETS?)\s+(?:HIT|REACHED|DONE)\b/gi,
    /\b(?:TP|TARGET)\s*(\d+)?\s*(?:✅|(?:IS\s+|HAS\s+BEEN\s+)?(?:HIT|REACHED|DONE|SMASHED)\b)/gi,
    /\bHIT\s+(?:TP|TARGET)\s*(\d+)?\b/gi,
  ],
  stopHit: [/\b(?:SL|STOP\s*-?\s*LOSS)\s+(?:HIT|TRIGGERED)\b|\bHIT\s+(?:THE\s+)?(?:SL|STOP\s*-?\s*LOSS)\b/gi],
};

const notYet = /(?:\bDO\s+NOT|\bDON['’]?T|\bNOT|\bNEVER|\bNO\s+NEED\s+TO|\bMAY|\bMIGHT|\bCOULD|\bWILL|['’]LL|\bWOULD|\bGOING\s+TO)\s+(?:[A-Z]+\s+){0,2}$/i;
const conditionBefore = /\b(?:IF|ONCE|WHEN|AFTER|UNTIL)\b/i;
const conditionAfter = /^[^\n!?;,]*?\b(?:AFTER|ONCE|WHEN|UNTIL|LATER|TOMORROW|SOON|IF(?!\s+YOU(?:['’]RE|\s+ARE|\s+HAVE|\s+STILL))|AT\s+(?:THE\s+)?(?:FIRST\s+)?(?:TP|TARGET)\s*\d*)\b/i;

/** False for negated, possible or conditional wording around the match. */
function isForNow(text: string, start: number, end: number): boolean {
  const sentence = text.slice(0, start).split(/[\n!?;]|\.(?!\d)/).at(-1) ?? '';
  const following = text.slice(end).split(/\.(?!\d)/)[0];
  return !notYet.test(sentence) && !conditionBefore.test(sentence) && !conditionAfter.test(following);
}

function find(text: string, list: RegExp[]): RegExpMatchArray | undefined {
  for (const pattern of list) {
    for (const match of text.matchAll(pattern)) {
      if (isForNow(text, match.index!, match.index! + match[0].length)) return match;
    }
  }
  return undefined;
}

const closeFillers = new Set(['THE', 'THESE', 'YOUR', 'MY', 'OUR', 'OPEN', 'FULL', 'REMAINING', 'RUNNING', 'THIS']);
const closeObjects = new Set(['NOW', 'ALL', 'IT', 'TRADE', 'TRADES', 'POSITION', 'POSITIONS', 'SIGNAL', 'SIGNALS', 'ORDER', 'ORDERS', 'BUY', 'BUYS', 'SELL', 'SELLS', 'EVERYTHING', 'FULLY', 'HERE']);

/** "Close gold now" and "close the trade", but not "daily close above 2650" or "close to TP1". */
function findClose(text: string, isInstrument: (word: string) => boolean): string | undefined {
  for (const match of text.matchAll(/\b(?:CLOSE|EXIT)\b((?:[ \t]+[A-Z0-9._]+){0,6})/gi)) {
    const before = text.slice(0, match.index);
    if (/\b(?:DAILY|WEEKLY|MONTHLY|HOURLY|CANDLE|CANDLES|MARKETS?|[HM]\d{1,2})\s+$/i.test(before)) continue;
    const words = match[1].trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/\.$/, ''));
    let i = 0;
    while (i < words.length && closeFillers.has(words[i].toUpperCase())) i += 1;
    const object = words[i];
    const closes = object === undefined
      ? words.at(-1)?.toUpperCase() === 'THIS' || /\bFULL\s+$/i.test(before)
      : closeObjects.has(object.toUpperCase()) || isInstrument(object);
    if (!closes || /^(?:ABOVE|BELOW|UNDER|OVER|BEYOND)$/i.test(words[i + 1] ?? '')) continue;
    const end = match.index! + (match[0].length - match[1].length);
    if (isForNow(text, match.index!, end)) return match[0].trim();
  }
  return undefined;
}

/** Every "TP2 to 2670" in the message; needs a number or a change word, so a restated level is not a change. */
function findTargets(text: string): TargetChange[] {
  const each = new RegExp(`(?:\\b(${changeVerb})${between})?\\b${targetWord}${targetNumber}((?:${changeWords})*)\\s*${price}((?:\\s*[/|,]\\s*\\d+(?:\\.\\d+)?\\b)*)`, 'gi');
  const found: TargetChange[] = [];
  for (const [, verb, number, words, first, more] of text.matchAll(each)) {
    if (!verb && !number && !/[A-Z]/i.test(words)) continue;
    found.push({ ...(number ? { index: Number(number) } : {}), price: first });
    for (const extra of more.match(/\d+(?:\.\d+)?/g) ?? []) found.push({ ...(number ? { index: Number(number) + found.length } : {}), price: extra });
  }
  return found;
}

export function parseAction(text: string, isInstrument: (word: string) => boolean): ParsedAction | undefined {
  const closed = find(text, patterns.closed);
  if (closed) return { action: { type: 'CLOSE' }, span: closed[0].trim() };

  const targetChange = find(text, patterns.target);
  const withTargets = (parameters: NonNullable<SignalAction['parameters']> = {}): Pick<SignalAction, 'parameters'> => {
    const targets = targetChange ? findTargets(text) : [];
    const all = { ...parameters, ...(targets.length > 0 ? { targets } : {}) };
    return Object.keys(all).length > 0 ? { parameters: all } : {};
  };

  const breakeven = find(text, patterns.breakeven);
  if (breakeven) return { action: { type: 'BREAKEVEN', ...withTargets() }, span: breakeven[0] };

  const stop = find(text, patterns.stop);
  if (stop) return { action: { type: 'MODIFY_SL', ...withTargets({ price: stop[1] }) }, span: stop[0] };

  if (targetChange) return { action: { type: 'MODIFY_TP', ...withTargets() }, span: targetChange[0] };

  const partial = find(text, patterns.partial);
  if (partial) {
    const percent = partial[1] ?? partial[2];
    return { action: { type: 'PARTIAL_CLOSE', parameters: { percentage: percent ? Number.parseInt(percent, 10) : 50 } }, span: partial[0] };
  }

  const close = findClose(text, isInstrument);
  if (close) return { action: { type: 'CLOSE' }, span: close };

  const cancel = find(text, patterns.cancel);
  if (cancel) return { action: { type: 'CANCEL' }, span: cancel[0] };

  const stopHit = find(text, patterns.stopHit);
  if (stopHit) return { action: { type: 'STATUS_UPDATE', parameters: { explanation: 'Stop-loss hit' } }, span: stopHit[0] };
  const hit = find(text, patterns.hit);
  if (hit) {
    const all = /^ALL/i.test(hit[0]);
    const index = hit[1] ? Number.parseInt(hit[1], 10) : undefined;
    return { action: { type: 'STATUS_UPDATE', parameters: { targetIndex: index, explanation: all ? 'All take-profits hit' : `Take-profit ${index ?? 1} hit` } }, span: hit[0] };
  }
  return undefined;
}

/**
 * New target list after a change. Numbered changes replace that target (or add the next one);
 * an unnumbered change replaces the whole list, since it states what the target is now.
 */
export function applyTargetChanges(current: readonly string[], changes: readonly TargetChange[]): string[] {
  const unnumbered = changes.filter((c) => c.index === undefined).map((c) => c.price);
  const next = unnumbered.length > 0 ? unnumbered : [...current];
  for (const { index, price: value } of changes) {
    if (index !== undefined) next[Math.min(index - 1, next.length)] = value;
  }
  return next;
}
