# Quickstart

Orientation for an agent session starting work in this repo.

## What this repo is

A WhatsApp bot for a GDG chapter that coordinates event work, reports post-event insight back to
the group, and — via a real Pipedream connection, not a bespoke per-platform adapter — can publish
to and read from social platforms when asked to. See `../README.md`.

## Current state

**Implementation in progress**, not greenfield — `AGENTS.md`'s own STATUS line is the authoritative
answer to "what's built." As of this writing: the floor (`config/`, `lib/`, `db/`), `transport/`,
`identity/`, `agent/`, `tools/pipedream/` + `tools/connections/` + `tools/roles/` +
`tools/memory/` + `tools/archive/` + `tools/automations/`, and `scripts/mock-whatsapp.ts`'s
end-to-end testing environment all exist and are live-tested. `scheduler/`'s rule-evaluation half
and `rules/` itself are still unbuilt. **Verify a path exists before referencing it regardless** —
`AGENTS.md` is kept current, but paths still move.

## The five things most likely to trip you up

1. **The proactive path is rule-driven, not model-driven.** If you find yourself writing a
   prompt that asks the model "should I post an update?", stop. The rule (or, for a standing
   automation, the trigger the human already approved) decides; the model only writes the words.
2. **Write and read credentials are meant to stay separate failure domains** (AGENTS.md rule 3).
   The two dedicated modules that once enforced this physically (`social/publish/`,
   `social/listen/`) were removed 2026-08-14 — never built, superseded by going through a real
   Pipedream connection directly. Whether a single Pipedream connection genuinely keeps read and
   write on separate credentials, or only separates them by `tools/pipedream/scope.ts`'s
   classification on top of one shared OAuth grant, has not been re-verified since the switch —
   check `docs/research/platform-research.md` §28 and Pipedream's own docs before assuming either
   way.
3. **Notion owns tasks.** There is no local task table. Access now goes through a Pipedream
   connection (plan 0003), not a dedicated Notion MCP server — but the "Notion is the source of
   truth, Anya doesn't own task state" rule is unchanged. Read `AGENTS.md`'s architectural rules
   before adding one.
4. **External facts belong in the research doc.** Do not hardcode a price, rate limit, or
   scope name from memory. `../docs/research/platform-research.md` has them with sources —
   though treat anything about `social/listen/`'s original design there as historical rather than
   current (see its own added 2026-08-14 notes).
5. **Anya profiles group members by default now — a deliberate 2026-08-13 reversal**, not the
   opposite. See `AGENTS.md`'s "Agent Guardrails" section for the correctness constraints that
   still apply (confidence/provenance required, low-confidence claims never volunteered, opt-out
   honoured retroactively) — the reversal is not a blank check.

## Where to look things up

| Question | Where |
|---|---|
| What does X's API cost per post? | research §17, §24 |
| Why aren't we using Postiz / Composio / Chat SDK? | research §10, §15, §18 |
| What can and can't be measured per platform? | research §19, §21, §26 |
| Pipedream's own pricing, tool coverage per app | research §28 |
| What's the monthly bill? | research §24–26, §28 |
| How is the agent session constructed? | `../docs/architecture.md`, `agents/architecture/agent-runtime.md` |
| What are the proactive rules? | research §20, then `product/` — still unbuilt, see `AGENTS.md`'s `src/rules/` note |
