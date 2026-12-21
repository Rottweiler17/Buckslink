# Signal accuracy, step 1: measurement on real messages (2026-12-21)

**Scope:** measure only. No code changed.

**Method:** a read-only transaction on `buckslink`. BucksLink's own deterministic parser (`deterministic-v1`) was run in a local script that printed **counts only**. No message text was read by Claude, which keeps within the terms-review finding that AI processing of Telegram content is not permitted.

## Numbers (all 17 stored messages: 8 synthetic from Oct, 9 real from 21 Dec)
| Measure | Count |
|---|---|
| Messages | 17 |
| Parsed as a signal or update (OBSERVED) | 9 |
| AMBIGUOUS | 1 |
| Not a signal (UNCLASSIFIED) | 7 |
| New-entry signals | 5. Entry type: UNKNOWN 3, LIMIT 1, RANGE 1 |
| Entry signals with any warning | 3, all "Entry price is present, but wording does not establish MARKET, LIMIT, or STOP" |
| Stored signals | 4: OBSERVED 2 (live), CLOSED 1 and CANCELLED 1 (synthetic) |

**Warning types across all messages:**
* "No supported entry or update instruction was found": 7. These are ordinary non-signal posts.
* "Action update does not specify an explicit instrument": 4.
* "Entry price is present, but wording does not establish MARKET, LIMIT, or STOP": 3.
* "Contradictory directional instructions detected": 1.

## Findings
1. **The dashboard tiles overstate the problem.**
   * "Total signals ingested: 17" counts **messages**, not signals.
   * "With warnings / incomplete: 15" counts **every message with any warning**, including the 7 non-signal posts and 4 follow-up updates that are fine in context.
   * Only **3 entry signals** actually carry a warning.
2. **The one real gap in parsing is the "@ price" style**, e.g. `SELL AUDJPY @ 104.440`. The price is captured, but the entry type stays UNKNOWN with a warning.
   * In common channel usage, "@ price" usually means "enter now, around this price".
   * Treating it as MARKET (or a new "AT_PRICE" type) is a **product decision for the owner**. The current behaviour is deliberately conservative.
3. SL and TP lines in the `SL : price (-35)` / `TP : price (+50)` style already parse correctly. Footer and promo lines are ignored correctly.
4. The sample is small: 9 real messages from one channel. Conclusions should be re-checked as more data arrives.

## Proposed plan (each step needs the owner's go-ahead)
1. **Fix the misleading tiles.** Show messages, signals, and "signals needing attention" separately, and stop counting non-signal posts as warnings. Display only; no parser change.
2. **Owner decision on "@ price".** Keep UNKNOWN, map to MARKET, or add an explicit "at price" entry type. Then implement it with synthetic test messages written to mimic the format. No real messages are committed.
3. **A small labelled evaluation set:** synthetic look-alikes of each channel style the owner monitors, with expected results, run in `npm test`. This measures accuracy over time without storing private messages in git.
