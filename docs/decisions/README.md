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
| [0005](0005-event-lifecycle-and-human-visible-state.md) | Events are local entities keyed to Notion; bot state mirrored to Notion, humans edit intent not state |
| [0006](0006-publishing-via-vendor-shared-app.md) | Publish via the vendor's shared platform apps (Model A); X stays direct |
| [0007](0007-whatsapp-session-storage.md) | File-based WhatsApp session storage; Postgres-backed is the named revisit path |
| [0008](0008-organizations-and-role-tiers.md) | Self-deploy per organization; domains and role tiers are fully custom per-org data, mapped onto a fixed capability catalog |

## Pending

Remaining open questions from [`../architecture.md`](../architecture.md) §8:

1. **Persona regression testing** — settled in principle (mechanical assertions now, `llm-rubric`
   after the first reply loop; see `../../agents/product/persona.md`). Promote to an ADR if the
   split proves contentious.

2. **BYO-app upgrade path** — does the publishing vendor allow supplying our own Meta/LinkedIn
   credentials later, as they document for YouTube? Does not block ADR 0006, but converts its
   accepted downsides from permanent to deferrable.

## Already settled in `AGENTS.md`

These are binding architectural rules, not open questions. Changing one requires a new ADR:
deterministic speak gate; persona never touches data; write/read credential separation; Notion
owns tasks; local mention cache; explicit session trigger gate; listening behind swappable
adapters.
