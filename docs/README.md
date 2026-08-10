# Docs

Human-facing documentation. Agent-facing repo guidance lives in [`../agents/`](../agents/).

## Contents

| Path | What it is |
|---|---|
| [`research/platform-research.md`](research/platform-research.md) | **The source of record for every external fact.** 26 sections: platform API limits, approval requirements, legal constraints, vendor pricing, and rejected options — each with sources and a verification date. |
| [`architecture.md`](architecture.md) | System design proposal: module boundaries, data flows, load-bearing decisions, open questions. |
| [`decisions/`](decisions/) | Architecture decision records. |

## Conventions

- **External facts live in `research/`, once.** Prices, rate limits, and scope names change.
  Other docs cite a research section (`§n`) rather than restating a number, so there is one
  place to update.
- **Research entries carry a verification date and a source.** If you cannot verify a claim,
  mark it `UNVERIFIED` rather than stating it.
- **Decisions that were considered and rejected are worth keeping.** Much of the value in
  `research/` is negative findings: options that look right and are not. Do not prune them —
  someone will otherwise propose them again.

## Why the research doc is unusually long

The project sits on top of five platforms (WhatsApp, LinkedIn, X, Instagram, Notion) whose
terms, pricing, and approval processes are the real constraints on what can be built — more
than any technical limit. Several plausible architectures were eliminated by a single verified
fact. That research is cheaper to keep than to redo.
