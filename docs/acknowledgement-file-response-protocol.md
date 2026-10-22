# Communication Protocol: File-Based Response Workflow

**Effective Date:** 2026-10-22  
**Applies To:** All Agent Operations in BucksLink  
**Rule:** Mandatory File-Based Completion Responses

---

## Protocol Overview

Whenever an engineering task, audit, or milestone is completed:
1. **Full Content in Markdown File:** The entire detailed report, code changes, test logs, and next steps will be written directly into a dedicated Markdown file (in `docs/` or project root).
2. **Concise Chat Notification:** The agent's chat response will provide a short summary and a direct clickable markdown link (`file:///...`) to the newly created file.
3. **Guardrail Enforced:** This instruction has been permanently added to [AGENTS.md](file:///d:/Trading/PipSync/AGENTS.md).
