# Signal accuracy, step 3: evaluation set and parser fixes (completion report, 2026-12-22)

## Result
| | Read correctly (of 41 invented messages) |
|---|---|
| Parser before | 14 |
| Parser now | 41 |

**This is not accuracy on real channels.** The messages were invented, and the parser was fixed against them, so 41 of 41 is expected. The set protects these formats from breaking again. No real message was read or stored.

## Misreads fixed
| Example | Before | Now |
|---|---|---|
| `XAUUSD BUY LIMIT 2650` | symbol "LIMIT" | XAUUSD, LIMIT 2650 |
| `GOLD BUY NOW` | symbol "NOW" | XAUUSD, MARKET |
| `BUY EUR/USD @ 1.0500` | symbol "EUR" | EURUSD, AT PRICE 1.0500 |
| `@ 2,650.50` | 2 | 2650.50 |
| `Risk 1-2%`, `TP 2640/2630/2620` | taken as the entry range | ignored / three targets |
| `SL 40 pips` | stop-loss price 40 | no stop-loss price, with a warning |
| `Entry: 2650` on its own line | no entry | AT PRICE 2650 |
| `BUY LIMIT ... 2648-2650` | second price lost | LIMIT with the range |
| `Move SL to entry` | ignored | BREAKEVEN |
| "Sell the rumour", "We will buy gold later" | a signal | ordinary chat |

## Interpretations the owner may want to change
- `CMP` (current market price) means enter at market.
- `Buy now @ 2650 - 2647` is MARKET, following the rule that explicit wording wins.
- `2650-55` means 2650 to 2655. If the shorthand would run backwards (`2698-02`), only the first price is used, with a warning.
- LONG and SHORT mean BUY and SELL.
- An unlisted symbol must be in capitals and come with a price, SL or TP.

## Known limits
- Commas are read as thousands separators, so a decimal comma with three digits (`1,050`) is misread.
- A distance such as `SL 40 pips` is not converted to a price.
- Signals already stored keep their old reading; new and edited messages use the new parser.

## Adding a channel's style
Add an **invented** look-alike, with different symbol and prices, plus its meaning to `tests/fixtures/signal-evaluation.ts`. `npm test` then checks it. Never paste a real message there.

## Files
`services/signal-engine/src/parser.ts`, `tests/fixtures/signal-evaluation.ts`, `tests/signal-evaluation.test.ts`, `package.json` (test list).
