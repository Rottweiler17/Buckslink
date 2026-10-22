# Compliance assessment (reviewed 2026-10-22; rechecked 2026-10-22 during parity audit)

## Decision

**Telegram AI/ML processing is blocked.** The Telegram API Terms state that data obtained from the Telegram platform must not be used to train, fine-tune, or otherwise develop, enhance, or deploy AI, machine-learning models, or similar technologies. This prevents the planned AI provider/fallback from receiving or processing Telegram message content. BucksLink (formerly referred to as PipSync) therefore implements no AI integration, prompt, model call, or AI-derived decision for Telegram data. Deterministic local parsing remains the only implemented interpretation path.

## Personal-account access conditions

Telegram documents the MTProto API as an API for customized clients and requires the developer to obtain their own `api_id`/`api_hash` through the owner's Telegram account. API clients are monitored for abuse; flooding/spamming is prohibited. The Terms also require privacy protection, user knowledge/consent for actions on their behalf, and prohibit interference with Telegram's normal functionality. A connection may only use the owner's account, its own registered API credentials, and sources the owner can legitimately access and deliberately enables. It must not circumvent controls, scrape broadly, falsify read state, or send messages.

Telegram update handling requires locally stored update state to avoid missing or applying updates twice; the database design and listener plan therefore make ingestion idempotent and recovery-aware. Secret chats are not in scope.

## Privacy and legal controls

Private/group content can contain personal data and confidential market commentary. Before production use, the owner must establish a lawful basis, confirm rights/permissions for each private source, publish or obtain any required notices/consents, set retention limits, secure storage, and seek jurisdiction-specific counsel where applicable. This document is an engineering compliance assessment, not legal advice.

## Required gate before real Telegram connectivity

1. Recheck the linked official terms at deployment time and record the date/version.
2. Confirm the owner created the API application and retains account control.
3. Record each source owner's authorization/legitimate access and explicitly enable it.
4. Store credentials/session locally with restrictive OS permissions; do not paste them into source, chat, or dashboards.
5. Keep AI processing disabled unless Telegram changes its terms and a new documented review approves it.

## Official sources

- [Telegram API Terms of Service](https://core.telegram.org/api/terms) — privacy obligations and the AI/ML prohibition.
- [Telegram APIs](https://core.telegram.org/api) — MTProto client API and authorization documentation.
- [Creating your Telegram application](https://core.telegram.org/api/obtaining_api_id) — own API credentials and anti-abuse guidance.
- [Working with Updates](https://core.telegram.org/api/updates) — sequence/recovery requirements and edit events.
- [Telegram Privacy Policy](https://telegram.org/privacy) — cloud-chat and personal-data context.

## Parity-audit recheck

The public reference product PipSync advertises AI/vision parsing and an AI/MCP assistant. That public behaviour does **not** remove BucksLink's Telegram restriction: the current official Telegram API Terms still prohibit using, accessing, or aggregating Telegram-platform data to train, fine-tune, develop, enhance, or deploy AI/ML technologies. Accordingly, reproducing reference-style AI/OCR parsing for Telegram messages is blocked. The compliant alternative in the current milestone is deterministic local parsing of explicitly allowlisted, authorized sources, or future non-Telegram data processing only after its own source-rights, privacy, vendor, and legal review.
