# Quickstart

Orientation for an agent session starting work in this repo.

## What this repo is

A WhatsApp bot for a GDG chapter that coordinates event work, publishes to social platforms,
listens for mentions, and proactively reports insight. See `../README.md`.

## Current state

Greenfield. `docs/` and `agents/` are populated; there is no `src/`, no `package.json`, and no
build. **Verify a path exists before referencing it** — `AGENTS.md` describes the agreed target
layout, not the current tree.

## The five things most likely to trip you up

1. **The proactive path is rule-driven, not model-driven.** If you find yourself writing a
   prompt that asks the model "should I post an update?", stop. The rule decides; the model
   only writes the message text.
2. **Publishing and listening use different credentials and must stay separate.** Listening
   services never receive account sessions. Mixing these is the fastest route to getting the
   chapter's social accounts banned.
3. **Notion owns tasks.** There is no local task table. If you are tempted to add one, read
   the architectural rules in `AGENTS.md` first.
4. **External facts belong in the research doc.** Do not hardcode a price, rate limit, or
   scope name from memory. `../docs/research/platform-research.md` has them with sources.
5. **Every group member is a real person.** Insight output aggregates; it does not profile
   named individuals.

## Where to look things up

| Question | Where |
|---|---|
| What does X's API cost per post? | research §17, §24 |
| Why aren't we using Postiz / Composio / Chat SDK? | research §10, §15, §18 |
| What can and can't be measured per platform? | research §19, §21 |
| Which listening vendor for which platform? | research §21, §22, §26 |
| What's the monthly bill? | research §24–26 |
| How is the agent session constructed? | `../docs/architecture.md` |
| What are the proactive rules? | research §20, then `product/` |
