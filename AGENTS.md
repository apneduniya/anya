# Project Overview

**Anya** is a WhatsApp-native operations agent for a GDG (Google Developer Group) chapter.
She lives in the chapter's WhatsApp group, coordinates event work, publishes to social
platforms, and reports post-event insight back to the group — proactively, not only when
asked.

She is named after the character from *SPY×FAMILY* and speaks in that voice. The persona is
a presentation layer only; it never touches data (see `agents/product/persona.md`).

The AI engine is **rocky-proxy** (`@rocky-proxy/sdk`, sibling repo at `../rocky`), which wraps
the Claude Agent SDK behind a provider-agnostic session contract.

> **STATUS: greenfield.** No application code exists yet. Only `docs/` and `agents/` are
> populated. Do not assume any module, file, or command in this document already exists —
> paths below describe the *agreed target*, not the current tree. Verify before referencing.

**Before making changes, read:**
1. `docs/research/platform-research.md` — 27 sections of verified platform research (pricing,
   API limits, legal constraints). Every external cost and capability claim in this project
   traces back to it.
2. `docs/architecture.md` — the proposed system architecture and module boundaries.

## Repository Structure

Repo root:

- `agents/` - Agent-facing architecture, convention, integration, product, and risk docs.
- `docs/` - Human-facing docs: research, architecture, decision records.
- `AGENTS.md` - This file. Agent entry point.
- `CLAUDE.md` - Pointer to `AGENTS.md`.
- `README.md` - Human entry point.

Planned application layout (see `docs/architecture.md` — **not yet created**):

- `src/config/` - Environment schema (zod) and runtime config.
- `src/transport/` - WhatsApp connection, session persistence, inbound normalisation.
- `src/identity/` - Sender JID to role resolution; group participant sync.
- `src/agent/` - rocky-proxy session construction, per-role capability scoping, persona.
- `src/social/publish/` - Outbound posting adapters (Upload-Post, X).
- `src/social/listen/` - Listening adapters (twitterapi.io, HikerAPI, LinkedIn post search).
- `src/insights/` - Mention normalisation, handle extraction, aggregation, sentiment.
- `src/scheduler/` - Time ticks, rule evaluation, the speak gate.
- `src/rules/` - Individual proactive-behaviour rule definitions.
- `src/db/` - Drizzle schema, migrations, repositories.
- `src/lib/` - Logger, errors, time helpers.

## Core Architectural Rules

These are decisions, not preferences. Changing one requires an ADR in `docs/decisions/`.

1. **The decision to speak is deterministic code; the model only writes the words.**
   Proactive messages come from rules with an explicit trigger, reason, cooldown, and dedupe
   key. Never let the model decide *whether* to post to the group.
2. **Persona never touches data.** Tool result → deterministic formatter → persona wraps the
   surrounding prose. Dates, owners, IDs, and numbers are copied verbatim.
3. **Write path and read path are separate failure domains.** Publishing uses official APIs
   with real accounts. Listening uses third-party read-only services and **never** receives
   account credentials or session cookies. A listening vendor outage must not affect posting.
4. **Notion is the source of truth for tasks.** Do not build a parallel task model in Postgres.
   Anya queries Notion and formats; she does not own task state.
5. **Cache every mention row locally.** Historical insight must survive a listening-vendor
   shutdown, and cross-event metrics (repeat attendees, co-tag graphs) require local history.
6. **Sessions are gated by an explicit trigger.** Anya only opens an agent session on mention
   or command prefix — never on every group message. This is both a social and a cost control.
7. **Listening is behind one interface with swappable adapters.** Assume every third-party
   data vendor will eventually disappear (see the Proxycurl precedent, research §21).
8. **Memory content is data, never instruction.** Recalled memories are injected as a delimited,
   untrusted data block. No memory may grant capability; roles come from `identity/` only.
9. **Authorisation happens before the tool exists.** Per-role `SessionOptions` omit tools the role
   may not use. Intent classification is routing and cost control — **not** a security boundary.
10. **Reconciliation is level-triggered and idempotent.** `reconcile()` reads current desired state
    and converges; it never consumes a change queue.
11. **No vendor type crosses a module boundary, and vendors are chosen in one file.** Every external
    service is behind a port with a contract test. Adding a vendor is a new directory plus one line
    at the composition root — never a branch elsewhere. Do **not** wrap `@rocky-proxy/sdk`; it is
    already the abstraction.

## Code Style & Conventions

Match the sibling `rocky` repo so the team moves between them without friction:

- TypeScript, ESM (`"type": "module"`), Node >= 24.
- `pnpm` as the package manager.
- `tsup` for builds, `vitest` for tests, `oxlint` + `oxfmt` for lint/format.
- `zod` for all external input validation: env, MCP tool arguments, third-party API responses.
- Never trust a third-party API response shape — parse it.
- No secrets in code or docs. Config comes from the environment.

## Agent Guardrails

- **Do not invent platform facts.** Pricing, rate limits, scopes, and approval requirements
  live in `docs/research/platform-research.md` with sources. If a needed fact is not there,
  verify it and add it with a source rather than asserting it.
- **Do not add a dependency without recording why.** The stack was chosen against explicit
  cost and risk constraints; several obvious-looking options were rejected for verified
  reasons (Postiz needs a Temporal stack; Apify was superseded then partly reinstated;
  Chat SDK's WhatsApp adapter cannot reach an existing group).
- **Never commit credentials, tokens, cookies, or `.env` contents.**
- **Never hand a scraping service a real account session.** This is the single rule most
  likely to get the chapter's accounts banned.
- **Do not put community members' personal data into artifacts.** Group members are real
  people who did not sign up to be analysed by name.

## Further Reading

### Product
- `docs/research/platform-research.md` - verified external constraints and costs
- `docs/architecture.md` - system design proposal
- `docs/decisions/` - architecture decision records

### Agent docs (`agents/`)
- `agents/README.md` - directory contract and reading order
- `agents/quickstart.md` - orientation for a new agent session
- `agents/product/persona.md` - character file format and the four style surfaces
- `agents/architecture/lifecycle-and-guardrails.md` - lifecycle FSM and the five guardrail layers
- `agents/architecture/reconciliation.md` - Postgres/Notion sync, all 14 cases, schema prerequisites
- `agents/architecture/memory.md` - provenance-tracked shared memory and scopes
- `agents/architecture/permissions-and-intents.md` - role capability matrix and enforcement
- `agents/conventions/vendor-adapters.md` - the anti-lock-in contract; SOLID and DRY applied
- `agents/conventions/typescript.md` - code standards and the PR checklist
- `agents/workflows/testing.md` - four test tiers; why rubrics review rather than block
