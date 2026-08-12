# 0014. Semantic memory search via a hosted embedding provider, behind a port

- **Status:** accepted
- **Date:** 2026-08-12
- **Supersedes:** nothing. Extends `agents/architecture/memory.md`'s recall path.

## Context

Recall was keyword-only, and end-to-end testing showed what that costs a user. Asked *"what do you
know about my dietary preferences"*, Anya found nothing — Postgres full-text shares no stem between
that phrasing and the stored row *"Priya is vegetarian and avoids dairy"*. Migration 0013 added
trigram matching, which fixed typos (`vegitarian` now hits) and, as measured, did **not** fix the
original case: `dietary preferences` scores 0.125 and `food restrictions` scores 0.000.

Memory that misses obvious matches reads as broken long before any scope rule matters. Closing it
needs embeddings, and **Anthropic has no embeddings API**, so it needs a provider this project does
not already have. Rule 11 and "do not add a dependency without recording why" make that a decision
rather than a commit.

Three options were considered, and the ordering this document originally expected turned out to be
wrong once the numbers were checked.

## Decision

**Use a hosted embedding provider — OpenAI `text-embedding-3-small` — reached only through an
`Embedder` port in `src/embeddings/`, with the vectors stored in a `pgvector` column.**

Truncated to **512 dimensions** via the model's Matryoshka support, not the default 1,536.

### Why hosted, when the earlier instinct was a local model

1. **It is effectively free.** $0.02 per 1M tokens. A memory is ~30 tokens to embed once; a recall
   query ~40 tokens per turn. At 50 triggered turns/day that is ~60K tokens/month — about
   **$0.001/month**. Cost is not a factor in either direction, which removes the main argument for
   running a model locally.
2. **Vectors are derived data, not a source of truth.** Every embedding is regenerable from
   `memories.content`, which is already stored and already the record of truth. So the Proxycurl
   lesson behind rule 7 does not bite here the way it bites on listening data: if the provider
   disappears, the cost is a re-embedding job, not lost history. That is a materially weaker
   lock-in than the phrase "adds a vendor" suggests, and it is the reason this decision inverts the
   earlier local-first instinct.
3. **RAM is the scarce resource on this box, not dollars.** ADR 0004 keeps the VM disposable and it
   already holds a live WhatsApp socket. Spending a few hundred MB of resident memory on an
   embedding model to save a tenth of a cent a month is the wrong trade.

### Why 512 dimensions

Storage, specifically on the plan actually in use. At 1,536 dimensions a vector is ~6 KB, so 10,000
memories is ~60 MB — **12% of Neon's free-plan 0.5 GB**, spent on a derived cache. At 512 it is
~2 KB and ~20 MB. Matryoshka truncation is a documented property of the model rather than a hack,
and retrieval quality at 512 is more than adequate for chapter-scale recall over short factual rows.

### What stays as it is

- **The classifiers stay on Anthropic.** `extract.ts`, `confirmation.ts` and `relevance.ts` keep
  using Haiku. OpenAI offers nothing there that Haiku does not, and adding a second inference vendor
  for parity's sake would be exactly the unrecorded dependency this project forbids. **One vendor,
  one job**: OpenAI is used for embeddings and nothing else.
- **Relevance ordering stays hybrid.** Vector similarity is added to full-text and trigram, not
  substituted for them. Keyword search wins on exact identifiers, names and short queries; the three
  signals fail in different directions.
- **Recall's visibility rules are untouched.** Embeddings change *which rows are relevant*, never
  *which rows are permitted* — entitlement and room (plan 0001 §4) apply identically before ranking
  ever matters.

## Consequences

**Easier:** a member asking in their own words gets an answer. That is the difference between memory
being a feature and being a demo.

**Harder / accepted:**

- A second external service in the live path. Behind a port with a fake, per
  `agents/conventions/vendor-adapters.md`, and **recall must degrade rather than fail** when it is
  unreachable — a missing embedding falls back to full-text plus trigram, which is exactly the
  behaviour that exists today.
- `OPENAI_API_KEY` becomes a config value. Recall works without it, less well.
- Writes gain an embedding call. Done on the extraction path, which is already explicitly
  "not latency-sensitive" (memory.md), never on the reply path.
- A backfill for existing rows, and re-embedding if the model or dimension count ever changes. The
  dimension is therefore recorded in config, not hardcoded at the call site.

## Revisit when

- A local embedding model becomes cheap enough in RAM to remove the external call entirely — the
  port makes that a new adapter, not a migration.
- Memory volume grows enough that 512 dimensions measurably hurts recall quality, or that vector
  storage becomes a real fraction of the plan's quota.
- Anthropic ships an embeddings API, at which point the vendor count drops back to one.
