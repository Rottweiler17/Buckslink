# BucksLink Project Identity Policy

**Official Product Name:** BucksLink  
**Former Working Title:** PipSync  
**Effective Date:** 2026-10-22  
**Status:** Active & Enforced

---

## 1. Scope & Guidelines

- **BucksLink** is the official name of this implementation platform going forward across all source code, documentation, UI branding, and reports.
- **PipSync** refers exclusively to the external, publicly documented reference platform that inspired our initial design.
- **No Blind Replacements:** Do not perform global find-and-replace operations. The following must remain intact:
  - References to the external PipSync reference product and its documentation.
  - External URLs (e.g., `https://pipsync.io/...`).
  - Internal package names and directory structures (e.g., `@pipsync/dashboard`, workspace paths).
  - Environment variable keys where backwards compatibility is maintained (e.g., `PIPSYNC_MODE`).
  - Historical architectural decision records and compliance citations.
- **Continuity:** The existing codebase, architecture, test suites, and Git history are fully preserved without restarting development or creating new projects.
