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
2. `architecture/overview.md`
3. the task-specific page for the area you are changing

## Directory Layout

- `product/`
  - what Anya does and why: persona, proactive-behaviour rules, insight definitions
- `architecture/`
  - system structure and module ownership boundaries
- `workflows/`
  - task-oriented procedures: testing, local run, credential setup
- `integrations/`
  - per-service guidance: rocky-proxy, Notion MCP, publish and listen adapters
- `risky-areas/`
  - places where an incorrect change is expensive: WhatsApp session state, account
    credentials, the speak gate, token expiry
- `conventions/`
  - coding contracts and repo rules

## Maintenance Rules

- Prefer one page per concrete topic.
- Avoid volatile counts and prices in these pages; cite the research doc section instead.
  External pricing changes often and duplicated numbers rot.
- Link to source-of-truth file paths.
- Update the smallest relevant page instead of expanding `AGENTS.md`.
- If a page states an external platform fact, it must cite `../docs/research/platform-research.md`
  or carry its own source link.
