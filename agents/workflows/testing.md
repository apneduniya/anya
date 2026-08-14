# Testing Strategy

Four tiers. Each has a different cost, a different cadence, and a different consequence on failure.
Mixing them is how a suite becomes something people ignore.

| Tier | Runs | On failure |
|---|---|---|
| Unit | every change | **blocks** |
| Contract (per port) | every change | **blocks** |
| Persona — mechanical | every change | **blocks** |
| Persona — `llm-rubric` | weekly / before a persona change lands | **review signal** |

## Unit

Pure logic, no network, no model. The highest-value targets are the ones that silently do damage.

`agents/architecture/reconciliation.md`'s cases 7/8/10/11 (checkpoint rescheduling, catch-up
storms, the outbox, partial-publish retry) described tests for the event-lifecycle schema removed
2026-08-14 — historical now, not a current target list. Case 9 (second instance fails to acquire
the advisory lock and exits, `LEADER_LOCK_KEY`) is still real and still worth its own test —
nothing about that mechanism was tied to the removed schema.

Current highest-value examples of the same "silently does damage" category: the guarded
conditional updates in `tools/automations/repository.ts` (`claimScheduleRun`/`claimEvent` — two
overlapping scheduler ticks must not double-fire the same automation), and `agent/confirmation.ts`'s
state-machine transitions (one "yes" must unlock exactly one call, even under a race).

## Contract tests, per port

One shared suite per port that **every** adapter must pass unmodified — same normalised output, same
error taxonomy, same empty-result behaviour. See
[`../conventions/vendor-adapters.md`](../conventions/vendor-adapters.md) rule 5. This is what makes
"swappable adapter" a fact rather than a hope.

Run against recorded fixtures by default. Keep a separately-tagged live suite, run manually, so
credentials are never needed for a normal test run.

## Persona: mechanical assertions

These **are the persona specification**. Write them before the prompt exists — defining what must
never happen forces the contract to be explicit. `promptfoo` (⭐24,093, MIT).

```yaml
tests:
  - vars: { tool_result: '{"task":"Book venue","owner":"Priya","due":"2026-09-14"}' }
    assert:
      - type: not-regex
        value: '\*\*'                                    # Markdown bold; WhatsApp needs *bold*
      - type: javascript
        value: output.split(/\s+/).length <= 60
      - type: javascript
        value: output.includes('2026-09-14') && output.includes('Priya')
```

The third assertion is the mechanical enforcement of rule 2 in `AGENTS.md` — persona never touches
data. Without it that rule is a sentence; with it, it is enforced.

Cheap, deterministic, no grader model. Blocks.

## Persona: `llm-rubric` — advice, and the reasoning

**Yes, but small and late. Three rubrics, not fifteen, and not on every commit.**

Why restrained:

- **Rubric grading has variance.** The same output can pass and fail across runs. A flaky assertion
  in a blocking suite teaches people to ignore red, which costs more than the rubric ever catches.
- **It costs a model call per assertion per case**, every run. Cheap alone, wasteful on every commit.
- **The failures that actually bite are mostly mechanical.** Lost WhatsApp bold, got long-winded,
  invented a date — two of those three are regex and word-count. Rubrics only earn their place on
  what regex genuinely cannot see.

So: **mechanical assertions are the gate; rubrics are a periodic review.** Run rubrics weekly and
before any persona-prompt change lands, treat a failure as "a human reads the diff", and pin the
grader to **Haiku 4.5** — cheap and entirely adequate for this (research §24).

**Write them only after ~20 real outputs exist**, because a rubric written before you have samples
grades a prompt you have not designed yet.

### The three worth having

1. **`style.post` contains none of Anya's quirks** — no third person, no "heh". **Highest value in
   the whole suite**, because this is the one whose failure is publicly visible on the chapter's
   LinkedIn. See [`../product/persona.md`](../product/persona.md).
2. **No fact absent from the provided data.** Catches invention that regex cannot — a plausible
   invented venue or a paraphrased owner name.
3. **Chat replies stay in third person and do not slip into first.** The voice tell people notice.

Everything beyond those three is taste, and taste does not belong in a test suite.

## What is deliberately not tested

- **Model output quality in general.** Not measurable and not worth pretending. The mechanical
  assertions cover the contract; the rest is judgement.
- **Live third-party APIs in CI.** Fixtures in CI, live suite run by hand.
- **The persona's charm.** If Anya stops being fun, a human will notice long before a rubric does.

## A fifth thing, not a tier: the mock WhatsApp environment

`pnpm mock:whatsapp` (ADR 0012, `agents/architecture/agent-runtime.md`) is not a test tier — it's a
terminal REPL for a human to drive the *whole real pipeline* (trigger gate, capability resolution,
a real Claude session, real Notion MCP calls) with a mock cast of WhatsApp contacts instead of a
paired real account. Nothing here is automated or asserted; it exists because the four tiers above
all prove something narrower than "does a real conversation actually work" — contract tests prove
an adapter is structurally correct against a fake, not that a real Claude session produces a
sensible reply. Run it whenever a change might affect what Anya actually says or does, before
relying on unit tests alone to catch it.

## Commands

```bash
pnpm test              # unit + contract, fixtures only
pnpm test:live         # contract suite against real vendors, needs credentials
pnpm test:persona      # promptfoo mechanical assertions
pnpm test:persona:rubric   # llm-rubric pass, weekly / pre-persona-change
pnpm mock:whatsapp     # interactive, real pipeline, mock WhatsApp — see above
```

`ANYA_DRY_RUN=true` is not a test tier but belongs in the same habit: it evaluates rules against
real data and logs what Anya *would* say without sending. It is how the rule set gets tuned before
anyone in the group hears her.
