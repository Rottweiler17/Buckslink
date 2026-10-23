# Milestone 3 Verification & Audit Report — BucksLink Risk & Position Sizing Engine

**Audit Date:** 2026-10-23T02:14:00+05:30  
**Repository:** `d:\Trading\PipSync`  
**Workspace Mode:** PostgreSQL + Synthetic Fixtures  
**Status:** AUDIT PASSED & HARDENED

---

## 1. Executive Summary

A comprehensive, focused audit was conducted on the Milestone 3 implementation of the deterministic simulation-only risk policy and position sizing engine. The audit evaluated mathematical dimensional correctness, multi-currency compatibility, boundary constraints (including pending and range entries), fail-closed enforcement of all risk ceilings, and complete simulation isolation from broker execution.

Confirmed defects and edge cases discovered during the audit were fixed and validated with unit and integration tests.

---

## 2. Position Sizing Formula & Dimensional Verification

### 2.1 Mathematical Formulation
The BucksLink position sizing engine computes hypothetical trade volume using the exact risk-to-stop model:

$$\text{CashRisk} = \text{Lots} \times \text{ContractSize} \times \Delta\text{Price}$$

$$\text{Lots} = \frac{\text{CashRisk}}{\text{ContractSize} \times \Delta\text{Price}}$$

Where:
- $\text{CashRisk}$ is in account currency (e.g., USD).
- $\text{ContractSize}$ is base asset units per standard lot (e.g., 100 oz for XAUUSD, 100,000 units for EURUSD, 100 barrels for USOIL).
- $\Delta\text{Price} = |\text{EntryPrice} - \text{StopLoss}|$ in quote currency per unit (e.g., USD/oz for XAUUSD).
- **Dimensional Check:**
  $$\frac{[\text{USD}]}{[\text{Units / Lot}] \times [\text{USD / Unit}]} = [\text{Lots}]$$
  The formula is dimensionally exact.

### 2.2 Currency Support & Compatibility Boundary
- **Supported:** Account currency strictly matching the instrument quote currency (e.g. Account currency `USD` with `XAUUSD`, `EURUSD`, `GBPUSD`, `USOIL`).
- **Unsupported & Blocked Fail-Closed:** Any cross-currency mismatch where account currency does not equal quote currency (e.g., account in `EUR` with `XAUUSD` or `EURUSD`, or `USD` account with `EURGBP` or `USDJPY`). Without real-time live FX triangulation rates, calculating position size across disparate currencies introduces risk distortion. The evaluator now explicitly validates `accountCurrency === quoteCurrency` and rejects mismatched currencies with `UNSUPPORTED_CURRENCY_CONVERSION`.

### 2.3 Buy/Sell, Range Entries, Quantization, and Floating-Point Rounding
- **BUY Trades:** Evaluated with entry $> \text{SL}$. If range entry $[P_{min}, P_{max}]$, worst-case risk occurs at $P_{max}$ (widest distance to $\text{SL}$). Range SL must be strictly $< P_{min}$; otherwise rejected with `SL_INSIDE_OR_ABOVE_ENTRY_RANGE`.
- **SELL Trades:** Evaluated with entry $< \text{SL}$. If range entry $[P_{min}, P_{max}]$, worst-case risk occurs at $P_{min}$ (widest distance to $\text{SL}$). Range SL must be strictly $> P_{max}$; otherwise rejected with `SL_INSIDE_OR_BELOW_ENTRY_RANGE`.
- **Quantization:** Raw lots are floored down to the nearest `lotStep` using an epsilon threshold (`Math.floor((rawLots + 1e-9) / lotStep) * lotStep`). Truncating/flooring guarantees that cash risk at stake never exceeds target cash risk due to lot-step rounding.
- **Minimum/Maximum Bounds:** If calculated quantized lots $< \text{minLotSize}$ (e.g., $0.01$), the trade is rejected fail-closed with `LOT_SIZE_BELOW_MINIMUM`. If calculated lots $> \text{maxLotSize}$, it is capped at `maxLotSize` with an explicit audit warning.

---

## 3. Risk Limits & Fail-Closed Policy Enforcement

| Policy Rule | Condition | Evaluator Response | Decision |
| :--- | :--- | :--- | :--- |
| **Missing Stop Loss** | No SL or empty string | `MISSING_STOP_LOSS` | `REJECTED` (0 lots) |
| **SL Direction Inversion** | BUY with $\text{SL} \ge \text{Entry}$, SELL with $\text{SL} \le \text{Entry}$ | `SL_ON_WRONG_SIDE_OF_ENTRY` | `REJECTED` (0 lots) |
| **Range SL Penetration** | SL inside or on wrong side of range | `SL_INSIDE_OR_..._RANGE` | `REJECTED` (0 lots) |
| **Non-Finite / Malformed** | `NaN`, `Infinity`, negative values | `INVALID_...` / `MALFORMED_...` | `REJECTED` (0 lots) |
| **Per-Trade Risk Ceiling** | Risk % $> \text{maxRiskPerTradePercent}$ | `PER_TRADE_RISK_LIMIT_EXCEEDED` | `REJECTED` (0 lots) |
| **Max Open Positions** | Count $\ge \text{maxOpenPositions}$ | `MAX_OPEN_POSITIONS_REACHED` | `REJECTED` (0 lots) |
| **Total Lot Exposure** | Post-trade lots $> \text{maxTotalExposureLots}$ | `TOTAL_EXPOSURE_LIMIT_EXCEEDED` | `REJECTED` (0 lots) |
| **Daily Loss Budget** | Realized loss + trade risk $> \text{maxDailyLoss}$ | `TRADE_WOULD_BREACH_DAILY_LOSS_LIMIT` | `REJECTED` (0 lots) |
| **Spread Constraint** | Market spread $> \text{maxAllowedSpreadPips}$ | `SPREAD_EXCEEDS_LIMIT` | `REJECTED` (0 lots) |
| **Slippage Expansion** | Adverse slippage expands loss $> \text{CashRisk}$ | `SLIPPAGE_EXPOSURE_WARNING` | `FLAGGED_FOR_REVIEW` |
| **Range Entry Warning** | Signal is range-based | `RANGE_ENTRY_EVALUATION` | `FLAGGED_FOR_REVIEW` |

### 3.1 State Invariance
The decision logic follows strict priority:
1. If `rejectionReasons.length > 0` $\rightarrow$ `REJECTED` with $0$ lots.
2. Else if `warnings.length > 0` $\rightarrow$ `FLAGGED_FOR_REVIEW` with hypothetical lots.
3. Else $\rightarrow$ `ACCEPTED`.
`FLAGGED_FOR_REVIEW` can never silently or automatically become `ACCEPTED`.

---

## 4. API & Dashboard Isolation Verification

- **Isolation from Broker Execution:** The simulation endpoints (`/api/simulation/evaluate` and `/api/simulation/instruments`) contain zero network connections, zero MT5 SDK references, and zero broker credentials. They operate entirely in-process using pure deterministic functions.
- **Input Validation:** Numeric inputs are strictly validated. Non-finite values (`NaN`, `Infinity`, strings) fail closed with clear error messages.
- **Dashboard Reason Display:** The dashboard displays all rejection reasons and warning badges with full audit details (`rawCalculatedLots`, `quantizedLots`, `cashRiskAtStake`, `slDistancePoints`).

---

## 5. Test Execution Evidence

All test suites were executed on the active system. Results:

### 5.1 Unit Test Suite
- **Command:** `npm test`
- **Output:**
  ```
  TAP version 13
  # Subtest: RiskEngine calculates exact hypothetical position size for XAUUSD ... ok
  # Subtest: RiskEngine calculates exact hypothetical position size for EURUSD ... ok
  # Subtest: RiskEngine strictly quantizes and rounds DOWN lots to avoid exceeding cash risk ... ok
  # Subtest: RiskEngine evaluates RANGE entry at worst-case boundary to protect risk budget ... ok
  # Subtest: RiskEngine fails closed with REJECTED on missing stop-loss ... ok
  # Subtest: RiskEngine fails closed when stop-loss is on the wrong side of entry ... ok
  # Subtest: RiskEngine enforces per-trade risk ceiling ... ok
  # Subtest: RiskEngine enforces maximum open positions limit ... ok
  # Subtest: RiskEngine enforces total exposure lot ceiling ... ok
  # Subtest: RiskEngine enforces daily loss limit threshold ... ok
  # Subtest: RiskEngine enforces spread ceiling constraint ... ok
  # Subtest: RiskEngine rejects trade when calculated lot size is below instrument minimum ... ok
  # Subtest: RiskEngine maintains deterministic reproducibility across multiple runs ... ok
  # Subtest: RiskEngine rejects unsupported cross-currency conversions fail-closed ... ok
  # Subtest: RiskEngine rejects non-finite and malformed numeric inputs fail-closed ... ok
  # Subtest: RiskEngine evaluates SELL range at worst-case entry and flags for review ... ok
  # Subtest: RiskEngine rejects SELL range when stop-loss is inside or below range ... ok
  # Subtest: RiskEngine warns and flags for review when slippage expands potential loss beyond risk budget ... ok
  1..53
  # tests 53, pass 53, fail 0
  ```

### 5.2 PostgreSQL Integration Suite
- **Command:** `$env:PIPSYNC_TEST_DATABASE_URL = "..."; npm run test:integration`
- **Output:**
  ```
  TAP version 13
  # Subtest: enforces source allowlisting and persists a message and initial signal ... ok
  # Subtest: deduplicates new and repeated edit events without adding revisions ... ok
  # Subtest: serializes concurrent edits and lists newest message only once ... ok
  # Subtest: applies follow-up reply action (BREAKEVEN) and records signal revision ... ok
  # Subtest: rolls back a failed write transaction ... ok
  # Subtest: persists across repository instances (restart recovery) ... ok
  # Subtest: handles out-of-order stale edits without regressing state in PostgreSQL ... ok
  # Subtest: flags ambiguous update when multiple same-instrument signals exist without reply-to in PostgreSQL ... ok
  # Subtest: rejects actions on terminal signals in PostgreSQL ... ok
  1..9
  # tests 9, pass 9, fail 0
  ```

### 5.3 Typecheck, Lint, and Production Build
- **`npm run typecheck`:** `tsc --noEmit -p tsconfig.json` $\rightarrow$ Exit code 0 (0 errors).
- **`npm run lint`:** `eslint .` $\rightarrow$ Exit code 0 (0 lint warnings/errors).
- **`npm run build`:** `npm run build --workspaces --if-present` $\rightarrow$ Exit code 0 (Next.js compiled 10 routes successfully).

---

## 6. Audit Verdict

Milestone 3 risk calculation, policy enforcement, and simulation API have passed all verification checks and are confirmed fail-closed.
Proceed to Milestone 4.
