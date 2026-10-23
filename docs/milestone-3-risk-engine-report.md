# Milestone 3 Completion Report: Deterministic Simulation-Only Risk Policy Engine

**Project:** BucksLink (formerly PipSync)  
**Date:** 2026-10-23  
**Status:** Complete & Verified · 100% Deterministic · Zero Broker Execution Paths  
**Safety Status:** Strictly Read-Only · Simulation Only · Zero MT5/Broker Connection · Zero Live Order Paths · Zero AI Telegram Data Processing  

---

## 1. Executive Summary

Milestone 3 delivers a deterministic, simulation-only risk policy engine for BucksLink. Operating exclusively in paper simulation mode, the engine evaluates incoming signals against explicitly supplied account risk parameters, instrument contract specifications, and real-time market context.

It calculates hypothetical position sizes (in standard lots) quantized strictly down to the instrument's `lotStep`, enforces multi-level portfolio constraints (per-trade risk ceilings, max open positions, total exposure lot limits, daily loss limits, spread constraints, and slippage tolerance), and fails closed with clear, actionable rejection reasons whenever any input is missing, malformed, or violates policy boundaries.

In accordance with [AGENTS.md](file:///d:/Trading/PipSync/AGENTS.md) and [Project.md](file:///d:/Trading/PipSync/Project.md):
- **Zero broker credentials or accounts are configured or stored.**
- **Zero MT5 execution SDKs, sockets, or trading endpoints exist.**
- **No real trades can be submitted, modified, or closed.**
- **No claim of profitability, edge, or live-trading readiness is made.**

---

## 2. Key Capabilities Implemented

### 2.1 Domain Contracts ([packages/contracts/src/risk.ts](file:///d:/Trading/PipSync/packages/contracts/src/risk.ts))
- **`SimulationAccountConfig`**:
  - `accountId`, `currency` (e.g., `USD`), `balance`, `equity`.
  - `riskPerTrade`: Configurable as percentage (e.g., `1.0%`) or fixed cash amount (e.g., `$100.00`).
  - `maxRiskPerTradePercent`: Hard risk ceiling (e.g., `2.0%`).
  - `maxOpenPositions` & `currentOpenPositionsCount`.
  - `maxTotalExposureLots` & `currentTotalExposureLots`.
  - `maxDailyLoss`: Hard daily loss threshold as percentage or fixed amount.
  - `dailyRealizedLoss`: Today's accumulated realized loss.
  - `maxAllowedSpreadPips`: Maximum permissible bid-ask spread.
  - `slippageTolerancePips`: Slippage threshold.
- **`InstrumentSpecification`**:
  - `symbol`, `contractSize` (e.g. 100 oz for XAUUSD, 100,000 for EURUSD, 1 for US30/BTCUSD).
  - `pipSize`, `pipValuePerStandardLot`, `minLotSize`, `maxLotSize`, `lotStep`.
- **`SimulationMarketContext`**:
  - `currentSpreadPips`, `estimatedSlippagePips`, `currentMarketPrice`.
- **`RiskEvaluationResult`**:
  - `decision`: `'ACCEPTED' | 'REJECTED' | 'FLAGGED_FOR_REVIEW'`.
  - `hypotheticalPositionSizeLots`, `effectiveEntryPrice`, `stopLossPrice`, `slDistancePoints`, `slDistancePips`, `cashRiskAtStake`, `riskPercentageOfBalance`.
  - Immutable audit trail in `auditDetails` tracking raw calculations, quantization steps, and post-trade exposure.

### 2.2 Sizing & Policy Engine ([services/risk-engine/src/risk-evaluator.ts](file:///d:/Trading/PipSync/services/risk-engine/src/risk-evaluator.ts))
1. **Deterministic Position Sizing Formula**:
   $$\text{CashRisk} = \text{Balance} \times \left(\frac{\text{RiskPercentage}}{100}\right)$$
   $$\text{RawLots} = \frac{\text{CashRisk}}{\text{ContractSize} \times |\text{EntryPrice} - \text{StopLossPrice}|}$$
   $$\text{QuantizedLots} = \left\lfloor\frac{\text{RawLots} + \epsilon}{\text{LotStep}}\right\rfloor \times \text{LotStep}$$
   - Always rounds **DOWN** to ensure actual cash risk at stake $\le$ target risk budget.
   - Prevents floating point quantization artifacts using epsilon buffering.
2. **Worst-Case Range Evaluation**:
   - For `RANGE` entries (e.g., `2340-2342`), evaluates at the worst-case boundary (BUY at `2342`, SELL at `2340`) so that hypothetical risk calculations protect against maximum potential loss.
3. **Fail-Closed Policy Enforcement**:
   - `MISSING_STOP_LOSS`: Trading without an explicit SL is strictly rejected.
   - `SL_ON_WRONG_SIDE_OF_ENTRY`: BUY with SL $\ge$ entry, or SELL with SL $\le$ entry rejected immediately.
   - `ZERO_RISK_DISTANCE`: Entry equal to SL rejected.
   - `PER_TRADE_RISK_LIMIT_EXCEEDED`: Risk percentage exceeding configured ceiling rejected.
   - `MAX_OPEN_POSITIONS_REACHED`: Attempting new trade when at position limit rejected.
   - `TOTAL_EXPOSURE_LIMIT_EXCEEDED`: Trade pushing total open lots above maximum rejected.
   - `DAILY_LOSS_LIMIT_BREACHED` / `TRADE_WOULD_BREACH_DAILY_LOSS_LIMIT`: Realized loss + trade risk exceeding daily ceiling rejected.
   - `SPREAD_EXCEEDS_LIMIT`: Market spread wider than account tolerance rejected.
   - `LOT_SIZE_BELOW_MINIMUM`: Calculated lot size below instrument minimum rejected (fail closed).
   - If any violation occurs: `decision = 'REJECTED'` and `hypotheticalPositionSizeLots = 0`.

### 2.3 Instrument Specifications Catalog ([services/risk-engine/src/instruments.ts](file:///d:/Trading/PipSync/services/risk-engine/src/instruments.ts))
Built-in specifications for core asset classes:
- **`XAUUSD` / `GOLD`**: 100 oz contract, 0.1 pip, $10/pip, 0.01 lot step.
- **`EURUSD` & `GBPUSD`**: 100,000 contract, 0.0001 pip, $10/pip, 0.01 lot step.
- **`US30`**: 1 contract, 1.0 pip, $1/pip, 0.01 lot step.
- **`BTCUSD`**: 1 contract, 1.0 pip, $1/pip, 0.01 lot step.

### 2.4 REST API Simulation Endpoints ([services/api/src/server.ts](file:///d:/Trading/PipSync/services/api/src/server.ts))
- `POST /api/simulation/evaluate`: Accepts validated request body and returns deterministic simulation results.
- `GET /api/simulation/instruments`: Exposes supported instruments specifications.
- CORS preflight updated to allow `POST` requests.

### 2.5 Interactive Read-Only Dashboard Simulation ([apps/dashboard/app/page.tsx](file:///d:/Trading/PipSync/apps/dashboard/app/page.tsx))
- Integrated a **"Hypothetical Risk Simulation"** panel into each structured signal card.
- User can trigger "Run Risk Simulation" to test paper position sizing against an active signal.
- Visualizes:
  - Decision badge (`ACCEPTED`, `REJECTED`, or `FLAGGED_FOR_REVIEW`).
  - Sized lot allocation (e.g. `0.10 lots` or `0.08 lots`).
  - Cash risk at stake (e.g. `$100.00 (1.00%)`).
  - SL distance in pips and points.
  - Rejection diagnostic reasons and warnings.
  - Prominent safety disclaimer: *"SIMULATION ONLY — No broker connection, no MT5 SDK, zero trade execution."*
- Proxy routes implemented at:
  - [apps/dashboard/app/api/simulation/evaluate/route.ts](file:///d:/Trading/PipSync/apps/dashboard/app/api/simulation/evaluate/route.ts)
  - [apps/dashboard/app/api/simulation/instruments/route.ts](file:///d:/Trading/PipSync/apps/dashboard/app/api/simulation/instruments/route.ts)

---

## 3. Test & Verification Results

### 3.1 Unit Test Suite
Command:
```powershell
npm test
```
Result: **48 passed, 0 failed, 0 skipped** across all 8 test suites:
- `tests/risk-engine.test.ts` (13 tests):
  - Exact hypothetical sizing for XAUUSD (`0.10 lots`).
  - Exact hypothetical sizing for EURUSD (`0.20 lots`).
  - Strict downward quantization to lotStep (`0.14 lots` from `0.1428`).
  - RANGE worst-case boundary evaluation (`0.08 lots` evaluated at max boundary `2342`).
  - Missing stop loss fail-closed rejection.
  - Inverted SL fail-closed rejection (BUY with SL > Entry; SELL with SL < Entry).
  - Per-trade risk ceiling enforcement (`PER_TRADE_RISK_LIMIT_EXCEEDED`).
  - Max open positions limit enforcement (`MAX_OPEN_POSITIONS_REACHED`).
  - Total exposure limit enforcement (`TOTAL_EXPOSURE_LIMIT_EXCEEDED`).
  - Daily loss threshold enforcement (`TRADE_WOULD_BREACH_DAILY_LOSS_LIMIT`).
  - Spread constraint enforcement (`SPREAD_EXCEEDS_LIMIT`).
  - Below minimum lot size fail-closed rejection (`LOT_SIZE_BELOW_MINIMUM`).
  - Deterministic reproducibility check across 20 iterations.
- `tests/api.test.ts` (7 tests): Includes `GET /api/simulation/instruments` and `POST /api/simulation/evaluate` contracts.
- `tests/parser.test.ts` (8 tests): Parser rules, multi-TP, conflicting SL/TP.
- `tests/context-resolver.test.ts` (8 tests): State transitions, terminal signals, edits.
- `tests/repository-consistency.test.ts` (3 tests): In-memory repository parity.
- `tests/ingestion.test.ts` (2 tests), `tests/config.test.ts` (2 tests), `tests/dashboard.test.ts` (5 tests).

### 3.2 PostgreSQL Integration Suite
Command:
```powershell
npm run test:integration
```
Result: **9 passed, 0 failed, 0 skipped** against local PostgreSQL instance (`buckslink`):
- All persistence, allowlisting, serialization, transaction rollback, and restart recovery tests passed.

### 3.3 Static Analysis & Production Build
- **Typecheck:** `npm run typecheck` $\rightarrow$ **0 errors**.
- **Linter:** `npm run lint` $\rightarrow$ **0 warnings, 0 errors**.
- **Production Build:** `npm run build` $\rightarrow$ Compiled Next.js 15.5.28 in 3.5s; all 10 static and dynamic routes compiled successfully.

### 3.4 Live HTTP API & Dashboard Proxy Verification
Executed live HTTP requests against running services:
1. `POST http://127.0.0.1:3001/api/simulation/evaluate`:
   - Input: XAUUSD BUY range 2340-2342, SL 2330, $10,000 balance, 1.0% risk.
   - Result: `Decision: FLAGGED_FOR_REVIEW`, `Lots: 0.08`, `CashRisk: $96.00`, `SLDistance: 12.00 points`.
2. `POST http://localhost:3000/api/simulation/evaluate` (Dashboard Proxy):
   - Result: Returned identical evaluation data.
3. Inverted SL Test (`POST` with BUY entry 2340, SL 2345):
   - Result: `Decision: REJECTED`, `Lots: 0`, Rejection reason: `SL_ON_WRONG_SIDE_OF_ENTRY`.

---

## 4. Modified & Created Artifacts

| File | Purpose |
| --- | --- |
| [packages/contracts/src/risk.ts](file:///d:/Trading/PipSync/packages/contracts/src/risk.ts) | Domain contracts for account configuration, instrument specs, and simulation evaluation. |
| [services/risk-engine/src/instruments.ts](file:///d:/Trading/PipSync/services/risk-engine/src/instruments.ts) | Catalog of standard instrument contract specifications (XAUUSD, EURUSD, GBPUSD, US30, BTCUSD). |
| [services/risk-engine/src/risk-evaluator.ts](file:///d:/Trading/PipSync/services/risk-engine/src/risk-evaluator.ts) | Core deterministic risk policy and lot sizing evaluation engine. |
| [services/api/src/server.ts](file:///d:/Trading/PipSync/services/api/src/server.ts) | Added `POST /api/simulation/evaluate` and `GET /api/simulation/instruments` routes. |
| [apps/dashboard/app/api/simulation/evaluate/route.ts](file:///d:/Trading/PipSync/apps/dashboard/app/api/simulation/evaluate/route.ts) | Next.js API route proxying simulation evaluate. |
| [apps/dashboard/app/api/simulation/instruments/route.ts](file:///d:/Trading/PipSync/apps/dashboard/app/api/simulation/instruments/route.ts) | Next.js API route proxying simulation instruments. |
| [apps/dashboard/app/page.tsx](file:///d:/Trading/PipSync/apps/dashboard/app/page.tsx) | Updated dashboard with interactive "Hypothetical Risk Simulation" section. |
| [tests/risk-engine.test.ts](file:///d:/Trading/PipSync/tests/risk-engine.test.ts) | Comprehensive test suite for risk sizing, boundary checks, quantization, and fail-closed logic. |
| [tests/api.test.ts](file:///d:/Trading/PipSync/tests/api.test.ts) | Added tests for simulation evaluate and instruments API endpoints. |
| [package.json](file:///d:/Trading/PipSync/package.json) | Added `tests/risk-engine.test.ts` to `npm test`. |

---

## 5. Limitations & Boundaries

1. **Simulation Only**: All calculations evaluate hypothetical position sizes and policy constraints. No broker order is ever constructed, signed, or transmitted.
2. **Fixed Quote Currency**: Sizing calculations currently assume USD account currency. Cross-currency conversion rates will be incorporated when currency feed adapters are implemented.
3. **No Live Execution Readiness**: This milestone does not imply profitability, live trading safety, or compliance with prop firm / broker rules.

---

## 6. Exact Next Milestone

**Milestone 4: Identity, Workspace Tenancy, and Compliance-Gated Ingestion Evaluation.**
- Implementation of multi-user workspace models, role-based access control (RBAC), and session security before any remote deployment.
- Formal legal compliance review against official Telegram terms of service for any personal account listener or webhook source.
