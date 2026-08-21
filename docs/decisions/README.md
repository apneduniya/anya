# Architecture Decision Records

One file per decision: `NNNN-short-slug.md`, numbered sequentially, never renumbered.

Write an ADR when a choice is **expensive to reverse** — a dependency the codebase will be
shaped around, a data-ownership boundary, a vendor the write path depends on. Do not write one
for reversible details.

## Template

```markdown
# NNNN. <Decision in one line>

- **Status:** proposed | accepted | superseded by NNNN
- **Date:** YYYY-MM-DD

## Context

What forces are in play. Cite research sections (`§n`) for external facts rather than
restating numbers.

## Decision

What we are doing, stated actively.

## Consequences

What becomes easier, what becomes harder, and what we are now committed to.

## Alternatives considered

What else was on the table and the specific reason it lost. Be concrete — "too complex" is not
a reason; "requires a Temporal server plus Elasticsearch on a 4 GB VM (§10)" is.
```

## Accepted

| ADR | Decision |
|---|---|
| [0001](0001-single-package.md) | Single package, not a pnpm workspace |
| [0002](0002-whatsapp-library.md) | `zaileys` as the WhatsApp transport, behind `transport/` |
| ~~[0003](0003-hosting.md)~~ | ~~Hetzner CX23~~ — superseded by 0004; retained as the fallback |
| [0004](0004-hosting-on-borrowed-aws.md) | Third-party AWS instance (`ap-south-1`), VM kept disposable; Neon Postgres |
| ~~[0005](0005-event-lifecycle-and-human-visible-state.md)~~ | ~~Events are local entities keyed to Notion; bot state mirrored to Notion, humans edit intent not state~~ — schema removed 2026-08-14, never wired to a writer |
| [0006](0006-publishing-via-vendor-shared-app.md) | Publish via the vendor's shared platform apps (Model A); X stays direct — mechanism now Pipedream, not Upload-Post (see the ADR's own added note) |
| [0007](0007-whatsapp-session-storage.md) | File-based WhatsApp session storage; Postgres-backed is the named revisit path |
| [0008](0008-organizations-and-role-tiers.md) | Self-deploy per organization; domains and role tiers are fully custom per-org data, mapped onto a fixed capability catalog |
| ~~[0009](0009-directory-sync.md)~~ | ~~External people-directory sync (Google Sheets today, port-based)~~ — superseded 2026-08-13 by plan 0003; `directory/` removed, membership/roles are chat-driven now (`tools/roles/`) |
| [0010](0010-vendoring-rocky-proxy.md) | `@rocky-proxy/*` vendored in full into `vendor/rocky-proxy/`, verified with zero dependency on the sibling rocky repo; Codex vendored but never registered (no per-session tool-scoping field) |
| [0011](0011-agent-runtime-and-notion-mcp.md) | Stateless per-turn rocky-proxy sessions; capability→tool mapping in three layers; a generalized write-confirmation gate required before Notion task writes could ship via chat — its Notion-specific MCP wiring since superseded by Pipedream (plan 0003) |
| [0012](0012-stickers-images-and-the-mock-testing-environment.md) | Sticker sending via an enum-constrained text marker, not an MCP tool; lazy-download inbound images; a mock WhatsApp environment for real end-to-end testing with no phone |
| [0013](0013-multi-group-support-and-the-trigger-rule-pipeline.md) | `chapter_groups` replaces a single group JID, domain-scoped per group; an ordered, extensible trigger-rule pipeline (mention/command, free name-keyword, opt-in cheap-model relevance classifier) with cooldown + volume-based cost control |
| [0014](0014-semantic-memory-search.md) | Vector embeddings for memory recall (OpenAI `text-embedding-3-small`, 512 dimensions via a dedicated `Embedder` port); degrades to full-text + trigram when unset, never required |
| [0015](0015-unified-scope-and-grants-model.md) | One visibility vocabulary (`src/scope/`) for every resource — `TurnScope`/`ResourceScope`/`GrantSubject`, `visibleTo` as the one predicate, `insertGrant`/`canShare` as the one share path — replacing three hand-written, already-drifted copies of the same rule |
| [0016](0016-pipedream-as-the-integration-broker.md) | Pipedream as the single third-party integration broker, replacing per-vendor MCP servers and a rejected Composio evaluation; ADR 0011 §3's three-layer capability model survives unchanged underneath it |
| [0017](0017-standing-automations.md) | Standing automations: one write-confirmed creation, then unattended forever; output audience/destination fixed at creation and applied by deterministic code, never re-derived from a firing's own output |
| [0018](0018-creator-mechanism.md) | Creator: a real, config-based authority tier above the organiser DM |
| [0019](0019-capability-catalog-cleanup.md) | Capability catalog cleanup: remove 6 dead keys, rename `event_admin` to `organiser_scope` |
| [0020](0020-chat-memory-viewer.md) | A chat/memory viewer (`viewer/`) as a second deployable, ADR 0001's own named trigger — a fully separate sibling project, not a pnpm workspace conversion, reusing `src/db/schema.ts`/`src/attachments/r2.ts` via plain relative imports |
| [0021](0021-recall-roster-consolidation.md) | Consolidate `whatdoyouknow`/`who_is`/`search_chat_history` into two general tools, `recall` + `roster`, matching how OpenClaw/Hermes/ElizaOS shape retrieval — never raw store access |

## Pending

Remaining open questions from [`../architecture.md`](../architecture.md) §8:

1. ~~**Persona regression testing**~~ **Settled, 2026-08-14 — not the way this originally said.**
   The plan here was `promptfoo` mechanical assertions plus a periodic `llm-rubric` grading pass;
   neither was installed. What's built instead (`agents/workflows/testing.md`,
   `agents/product/persona.md`'s "Enforcement" section): plain `vitest` assertions
   (`src/agent/persona/index.test.ts`, `verification-corpus.test.ts`) for the mechanical half, and
   a human voice-quality pass via `pnpm mock:whatsapp` for the half nothing automated can judge.

2. **BYO-app upgrade path** — this question was framed around Upload-Post (ADR 0006's original
   vendor) documenting custom credentials for YouTube. The vendor is Pipedream now (ADR 0006's
   added note); no equivalent BYO-credentials question has been asked of Pipedream specifically,
   so this is stale as worded rather than answered — revisit if it comes up again.

## Formalized, 2026-08-14

Three large, expensive-to-reverse decisions existed only as working "plan" docs
(`docs/plans/0001`, `0003`, `0004`) until this date, despite each one clearing this page's own bar
for an ADR (a data-ownership boundary; the vendor the write path now depends on; a new,
permanent-authority write shape). Formalized as ADRs 0015–0017 above, each pointing back to its
plan doc for the full research and edge-case trail rather than duplicating it.

## Already settled in `AGENTS.md`

These are binding architectural rules, not open questions. Changing one requires a new ADR:
deterministic speak gate; persona never touches data; write/read credential separation; explicit
session trigger gate. Three items this list used to name here no longer hold as stated — `AGENTS.md`
itself already carries the correction: "Notion owns tasks" was generalized to "whichever
task-tracking app is actually connected" (rule 4, 2026-08-14); "local mention cache" (rule 5) and
"listening behind swappable adapters" (rule 7) are both retired, 2026-08-14 — the schema and port
they named were never built and are now formally dropped.
