# Agent Docs

This directory is the system of record for agent-facing repo guidance. Keep topic pages small,
specific, and mechanically checkable where possible.

## Recommended Reading Order

For product work:
1. `quickstart.md`
2. `../docs/architecture.md`
3. `product/` — the page for the capability you are changing
4. `../docs/research/platform-research.md` — the section covering the platform you are touching

For infrastructure work:
1. `quickstart.md`
2. `architecture/agent-runtime.md` — session lifecycle, capability→tool mapping (no dedicated
   `overview.md` exists; this is the closest thing to one)
3. the task-specific page for the area you are changing

## Directory Layout

- `product/`
  - what Anya does and why: persona, proactive-behaviour rules, insight definitions
- `architecture/`
  - system structure and module ownership boundaries. Two files here are historical, not current —
    `lifecycle-and-guardrails.md` and `reconciliation.md` both describe a schema removed 2026-08-14,
    never wired to a writer; `directory-sync.md` describes a sync pipeline removed 2026-08-13. Each
    carries its own note saying so.
- `workflows/`
  - task-oriented procedures: testing, local run, credential setup
- `integrations/`
  - per-service guidance: rocky-proxy, MCP (batch sync vs. live tool access — Notion goes through
    the generic Pipedream broker, not a dedicated server)
- `conventions/`
  - coding contracts and repo rules

There is no `risky-areas/` directory yet — an earlier version of this page described one (WhatsApp
session state, account credentials, the speak gate, token expiry). That guidance currently lives
inside `workflows/whatsapp-pairing.md` and the relevant `architecture/*.md` pages instead of a
dedicated directory; worth creating if risky-area guidance outgrows those pages.

## Maintenance Rules

- Prefer one page per concrete topic.
- Avoid volatile counts and prices in these pages; cite the research doc section instead.
  External pricing changes often and duplicated numbers rot.
- Link to source-of-truth file paths.
- Update the smallest relevant page instead of expanding `AGENTS.md`.
- If a page states an external platform fact, it must cite `../docs/research/platform-research.md`
  or carry its own source link.
