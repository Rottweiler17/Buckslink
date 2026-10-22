# BucksLink agent guardrails (formerly PipSync)

- `Project.md` is the master specification.
- Keep Milestone 1 read-only. Never add MT5 execution APIs, SDK calls or hidden order paths.
- Do not add AI processing for Telegram data unless `docs/compliance.md` is formally re-reviewed against current official Telegram terms.
- Use synthetic fixtures in tests; never commit credentials, sessions or private messages.
- After completing work on any task or milestone, write the full detailed completion response/report into a dedicated Markdown file in the repository and provide a direct clickable file link.
