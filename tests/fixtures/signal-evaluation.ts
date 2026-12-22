/**
 * Labelled evaluation set for the signal parser (signal accuracy, step 3).
 * Every message is INVENTED. Never paste a real channel message here (AGENTS.md): write a look-alike
 * with different symbols and prices. To cover a new channel style, add a look-alike and what it means.
 */
export interface EvaluationCase {
  style: string;
  text: string;
  /** null: ordinary chat, must not become a signal. */
  expected: null | {
    direction?: 'BUY' | 'SELL';
    instrument?: string;
    /** MARKET | LIMIT 1.05 | STOP 1.05 | AT_PRICE 1.05 | RANGE 1-2 | LIMIT 1-2 | UNKNOWN */
    entry?: string;
    sl?: string;
    tps?: string[];
    action?: string;
  };
}

const gold = { direction: 'BUY', instrument: 'XAUUSD', sl: '2640', tps: ['2660'] } as const;
const buyGold = (entry: string) => ({ ...gold, tps: [...gold.tps], entry });

export const EVALUATION_SET: EvaluationCase[] = [
  // Price without order-type wording
  { style: 'at-price', text: 'SELL CADJPY @ 108.250\n\nSL : 108.600 (-35)\nTP : 107.750 (+50)', expected: { direction: 'SELL', instrument: 'CADJPY', entry: 'AT_PRICE 108.250', sl: '108.600', tps: ['107.750'] } },
  { style: 'at-price', text: '🟢 BUY GOLD 2650 🟢\n🎯 TP 2660\n🛑 SL 2640', expected: buyGold('AT_PRICE 2650') },
  { style: 'at-price', text: 'SELL GBPUSD AT 1.2700 SL 1.2750 TP 1.2600', expected: { direction: 'SELL', instrument: 'GBPUSD', entry: 'AT_PRICE 1.2700', sl: '1.2750', tps: ['1.2600'] } },
  { style: 'at-price', text: 'BUY #XAUUSD 2650 SL 2640 TP 2660', expected: buyGold('AT_PRICE 2650') },
  { style: 'at-price', text: 'LONG BTCUSD 60,000 SL 59,000 TP 62,000', expected: { direction: 'BUY', instrument: 'BTCUSD', entry: 'AT_PRICE 60000', sl: '59000', tps: ['62000'] } },
  { style: 'at-price', text: 'BUY XAUUSD @ 2,650.50 SL 2,640 TP 2,660', expected: buyGold('AT_PRICE 2650.50') },
  { style: 'at-price', text: 'BUY EUR/USD @ 1.0500 SL 1.0450 TP 1.0600', expected: { direction: 'BUY', instrument: 'EURUSD', entry: 'AT_PRICE 1.0500', sl: '1.0450', tps: ['1.0600'] } },
  // Entry on its own line
  { style: 'entry-line', text: 'BUY XAUUSD\nEntry: 2650\nSL: 2640\nTP: 2660', expected: buyGold('AT_PRICE 2650') },
  { style: 'entry-line', text: 'SELL US30\nEntry Price - 39000\nStop Loss - 39100\nTake Profit 1 - 38900\nTake Profit 2 - 38800', expected: { direction: 'SELL', instrument: 'US30', entry: 'AT_PRICE 39000', sl: '39100', tps: ['38900', '38800'] } },
  { style: 'entry-line', text: 'Pair: GBPJPY\nSELL STOP\nEntry: 190.500\nSL: 191.000\nTP: 189.500', expected: { direction: 'SELL', instrument: 'GBPJPY', entry: 'STOP 190.500', sl: '191.000', tps: ['189.500'] } },
  // Symbol before direction
  { style: 'symbol-first', text: 'XAUUSD BUY LIMIT 2650\nSL 2640\nTP 2660', expected: buyGold('LIMIT 2650') },
  { style: 'symbol-first', text: 'EUR/USD SELL STOP 1.0500\nSL 1.0550\nTP 1.0400', expected: { direction: 'SELL', instrument: 'EURUSD', entry: 'STOP 1.0500', sl: '1.0550', tps: ['1.0400'] } },
  { style: 'symbol-first', text: 'GOLD BUY NOW\nSL 2640\nTP 2660', expected: buyGold('MARKET') },
  { style: 'symbol-first', text: 'XAUUSD SELL 2650-2655\nSL 2662\nTP1 2640', expected: { direction: 'SELL', instrument: 'XAUUSD', entry: 'RANGE 2650-2655', sl: '2662', tps: ['2640'] } },
  // Enter immediately
  { style: 'market', text: 'SELL NOW GOLD S/L 2660 T/P 2640', expected: { direction: 'SELL', instrument: 'XAUUSD', entry: 'MARKET', sl: '2660', tps: ['2640'] } },
  { style: 'market', text: 'Buy gold now @2650 - 2647\nSL 2640\nTP 2660', expected: buyGold('MARKET') },
  { style: 'market', text: 'BUY XAUUSD CMP 2650 SL 2640 TP 2660', expected: buyGold('MARKET') },
  // Explicit pending orders
  { style: 'pending', text: 'SELL STOP GBPJPY 190.500 SL 191.000 TP 189.500', expected: { direction: 'SELL', instrument: 'GBPJPY', entry: 'STOP 190.500', sl: '191.000', tps: ['189.500'] } },
  { style: 'pending', text: 'BUY LIMIT XAUUSD 2648-2650 SL 2640 TP 2660', expected: buyGold('LIMIT 2648-2650') },
  // Entry zones
  { style: 'zone', text: 'BUY XAUUSD 2648-2650 SL 2640 TP 2660', expected: buyGold('RANGE 2648-2650') },
  { style: 'zone', text: 'BUY GOLD ZONE 2650 - 2648\nSL 2640\nTP 2660', expected: buyGold('RANGE 2648-2650') },
  { style: 'zone', text: 'BUY GOLD 2650-55\nSL 2640\nTP 2660', expected: buyGold('RANGE 2650-2655') },
  // Several targets, and numbers that are not prices
  { style: 'targets', text: 'SELL XAUUSD 2650 SL 2660 TP 2640/2630/2620', expected: { direction: 'SELL', instrument: 'XAUUSD', entry: 'AT_PRICE 2650', sl: '2660', tps: ['2640', '2630', '2620'] } },
  { style: 'targets', text: 'BUY XAUUSD 2650\nSL 2640\nTP1: 2655\nTP2: 2660\nTP3: OPEN\nRisk 1-2%', expected: { direction: 'BUY', instrument: 'XAUUSD', entry: 'AT_PRICE 2650', sl: '2640', tps: ['2655', '2660', 'OPEN'] } },
  { style: 'targets', text: 'BUY EURUSD 1.0500 SL 40 pips TP 80 pips', expected: { direction: 'BUY', instrument: 'EURUSD', entry: 'AT_PRICE 1.0500', tps: [] } },
  { style: 'targets', text: 'BUY NAS100 20,150 SL 20,050 TP 20,300, 20,400', expected: { direction: 'BUY', instrument: 'NAS100', entry: 'AT_PRICE 20150', sl: '20050', tps: ['20300', '20400'] } },
  { style: 'targets', text: 'XAU/USD | SELL | 2650\nSL: 2660\nTP: 2640, 2630', expected: { direction: 'SELL', instrument: 'XAUUSD', entry: 'AT_PRICE 2650', sl: '2660', tps: ['2640', '2630'] } },
  { style: 'targets', text: 'BUY AAPL 190 SL 185 TP 200', expected: { direction: 'BUY', instrument: 'AAPL', entry: 'AT_PRICE 190', sl: '185', tps: ['200'] } },
  // Follow-ups
  { style: 'follow-up', text: 'EURUSD SELL TP1 HIT +40 pips', expected: { instrument: 'EURUSD', action: 'STATUS_UPDATE' } },
  { style: 'follow-up', text: 'TP1 HIT ✅ +50 pips', expected: { action: 'STATUS_UPDATE' } },
  { style: 'follow-up', text: 'XAUUSD TP2 HIT 🔥', expected: { instrument: 'XAUUSD', action: 'STATUS_UPDATE' } },
  { style: 'follow-up', text: 'Move SL to entry', expected: { action: 'BREAKEVEN' } },
  { style: 'follow-up', text: 'Close half now', expected: { action: 'PARTIAL_CLOSE' } },
  { style: 'follow-up', text: 'Move SL to 2652', expected: { action: 'MODIFY_SL' } },
  { style: 'follow-up', text: 'Cancel pending order', expected: { action: 'CANCEL' } },
  // Ordinary chat
  { style: 'chat', text: 'Sell the rumour, buy the news today', expected: null },
  { style: 'chat', text: 'BUY OUR VIP PLAN NOW 50 off', expected: null },
  { style: 'chat', text: 'We will buy gold later, wait for confirmation', expected: null },
  { style: 'chat', text: 'Gold short term outlook: 2600 is support', expected: null },
  { style: 'chat', text: 'EURUSD +30 pips running', expected: null },
  { style: 'chat', text: 'Good morning traders, NFP at 14:30', expected: null },
];
