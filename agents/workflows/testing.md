# Testing Strategy

Four tiers. Each has a different cost, a different cadence, and a different consequence on failure.
Mixing them is how a suite becomes something people ignore.

| Tier | Runs | On failure |
|---|---|---|
| Unit | every change | **blocks** |
| Contract (per port) | every change | **blocks** |
| Persona — mechanical | every change | **blocks** |
| Persona — human voice-quality pass (`pnpm mock:whatsapp`) | before a persona change lands | **review signal** |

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

## Persona: mechanical assertions — built with `vitest`, not `promptfoo`

**Superseded from this section's original plan, 2026-08-14.** This originally specified
`promptfoo` (⭐24,093, MIT) as the mechanical-assertion runner. It was never installed —
`package.json` has no `promptfoo` dependency, and AGENTS.md's "do not add a dependency without
recording why" made adopting a whole grading framework for what turned out to be a handful of
structural checks not worth it. What's actually built, in plain `vitest`
(`src/agent/persona/index.test.ts`): WhatsApp-markup-only assertions, the style-surface leakage
guard (chat-only flavor never reaching `post`/`report`), the telepathy safety rule's presence,
`topics` reaching the assembled prompt, no em dash in any shipped `messageExamples` response — the
same specification-by-assertion idea the original design called for, same mechanical/deterministic
posture, just without a second test framework alongside `vitest`.

These checks mechanically enforce the structural persona properties listed above. Rule 2 in
`AGENTS.md` — persona never touches data — remains a prompt-level contract (`style.all`'s "copy
dates, owners, IDs, numbers verbatim") rather than an assertion in this suite: no test here feeds a
known value through and checks the generated reply still contains it unchanged. Closing that gap
would need a real model call, since `fake/`'s test double never actually generates text — the same
limitation this codebase already lives with elsewhere. Cheap, deterministic, no grader model.
Blocks what it does check.

## Persona: voice-quality review — a human pass, not `llm-rubric`

**Also superseded, 2026-08-14.** The original plan was a periodic `llm-rubric` grading pass (three
rubrics, Haiku-graded, run weekly). What's built instead: `src/agent/persona/
verification-corpus.fixture.ts` — a fixed corpus covering the situational categories persona.md
names (reminder, nudge, conflict de-escalation, celebration, jargon confusion, telepathy joke,
capability refusal, "Creator" address, a "~nya" flourish, a setback delivered lightly, group
banter, genuine distress, welcome, mission framing) — structurally checked by
`verification-corpus.test.ts` (no Markdown, no em dash, a length ceiling, the telepathy disclaimer
present, "Creator" scoped to its one example). For the human voice-quality pass: `mock:whatsapp` is
a free-text REPL and does not load or drive the corpus itself — a human manually retypes each
corpus scenario into it against the `anya-mock` fixtures, then scores the resulting reply against
persona.md's own Anya-likeness checklist.

The reasoning for not automating the voice-quality half is the same the original `llm-rubric` plan
gave for staying small: rubric grading has variance, and `fake/` (the test double used everywhere
else) has no real model behind it, so nothing in the automated suite can actually judge "does this
sound like Anya" — only a human, reading real output from a real session, can. See
[`../product/persona.md`](../product/persona.md)'s own "Enforcement" section for the authoritative,
kept-current description of this.

## What is deliberately not tested

- **Model output quality in general.** Not measurable and not worth pretending. The mechanical
  assertions cover the contract; the rest is judgement.
- **Live third-party APIs in CI.** Fixtures in CI, live suite run by hand.
- **The persona's charm.** If Anya stops being fun, a human will notice long before a rubric does.

## A fifth thing, not a tier: the mock WhatsApp environment

`pnpm mock:whatsapp` (ADR 0012, `agents/architecture/agent-runtime.md`) is not a test tier — it's a
terminal REPL for a human to drive the *whole real pipeline* (trigger gate, capability resolution,
a real Claude session, real Pipedream MCP calls for any connected app) with a mock cast of
WhatsApp contacts instead of a paired real account. Nothing here is automated or asserted; it exists because the four tiers above
all prove something narrower than "does a real conversation actually work" — contract tests prove
an adapter is structurally correct against a fake, not that a real Claude session produces a
sensible reply. Run it whenever a change might affect what Anya actually says or does, before
relying on unit tests alone to catch it.

## Commands

```bash
pnpm test              # unit + contract + persona mechanical assertions, fixtures only
pnpm test:live         # contract suite against real vendors, needs credentials
pnpm mock:whatsapp     # interactive, real pipeline, mock WhatsApp — the human voice-quality pass
```

`ANYA_DRY_RUN=true` is not a test tier but belongs in the same habit: it evaluates rules against
real data and logs what Anya *would* say without sending. It is how the rule set gets tuned before
anyone in the group hears her.
