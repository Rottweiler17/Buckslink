# Data model

`database/migrations/001_initial_observatory.sql` defines the initial PostgreSQL schema.

| Entity | Purpose | Key constraints |
| --- | --- | --- |
| `telegram_sources` | An accessible chat deliberately configured for monitoring | unique Telegram chat ID; `enabled` defaults false |
| `telegram_messages` | Current logical message state | unique `(source_id, telegram_message_id)` |
| `message_revisions` | Immutable content snapshots for original/edit events | unique message/revision number |
| `signals` | Read-only parsed observation root | numeric stop loss; JSON entry/TP details; no executable fields |
| `signal_revisions` | Versioned deterministic interpretation and uncertainty | references source message and signal |

`entry_specification` stores type and price as structured JSON. Prices use decimal strings in TypeScript and PostgreSQL `NUMERIC(20,8)` where a numeric column is useful. No prices or directions are invented: nullable fields and `UNCLASSIFIED`/`AMBIGUOUS` status represent absence or uncertainty.

Later migrations—not part of this milestone—may add account, risk_profile, trade_intent, execution_attempt, broker_order, broker_position and audit_event tables. They must not be introduced as a route to live trading before their own safety milestone.
