# 0005. Events are local entities keyed to Notion; bot state is mirrored to Notion for humans

- **Status:** accepted; its schema removed 2026-08-14 (see note below) — never wired to a writer
- **Date:** 2026-08-10

> **2026-08-14 note:** the `events`/`event_checkpoints`/`rule_firings`/`outbox` tables this
> decision produced were confirmed empty and dropped — no reconciliation loop, scheduler
> rule-evaluation, or Notion sync ever wrote to them. Two things changed since this was written:
> "Notion owns tasks" is no longer Notion-specific (AGENTS.md rule 4 — whichever app is actually
> connected), and live per-need lookups through that connection cover what's actually been needed
> so far. The reasoning below (why a pure-Notion model can't dedupe rule firings) is still sound if
> a real event-lifecycle rule engine is ever built; nothing here was wrong, it just never got used.

## Context

`architecture.md` §8 left open whether an "event" is a Notion database row or a local entity
referencing one. A binding rule says **Notion owns tasks** (`AGENTS.md`), so the naive reading is
that Notion should own events too.

Three constraints make a pure-Notion model unworkable:

1. **Rule dedupe needs local transactional writes.** The speak gate dedupes on
   `(ruleId, entityId, day)`. Writing "T-7 reminder sent" back to a Notion property on every fire
   is slow, race-prone under concurrent ticks, and pollutes a human document with machine
   bookkeeping.
2. **Baselines need a computed history.** `engagement_anomaly` compares against a rolling median
   of the last five events. That is a derived series, not a Notion property.
3. **Mention rows need a stable foreign key.** The mention cache — the thing that must survive a
   listening-vendor shutdown (research §22) — has to join to something durable. A Notion row is
   not a foreign key.

Notion's API also rate-limits at roughly 3 requests/second average, so a per-minute tick that
reads the whole event set spends budget for nothing.

But the opposite extreme is also wrong: if all state is in Postgres, the chapter cannot see what
Anya thinks is happening or intervene when she is wrong. A bot whose state is invisible is a bot
people stop trusting.

## Decision

**Split by what each system is good at, and split human interaction into *state* versus *intent*.**

- **Postgres is authoritative for machine state**: lifecycle phase, which checkpoints have fired,
  rule firing history, computed baselines, mention cache, and their foreign keys. Events are local
  rows keyed by `notion_page_id` (Notion page IDs are stable).
- **Notion owns human truth**: event name, date, venue, tasks, owners. Organisers keep editing
  where they already work.
- **Notion additionally carries a mirror**: an "Event Ops" database that Anya writes to on each
  reconcile, showing current phase, checkpoints fired, last insight run, and next scheduled
  action. Read-only by convention.
- **Humans edit intent, never state.** A small, explicit set of override fields on the mirror is
  the only thing Anya reads back:

  | Override | Effect |
  |---|---|
  | `Paused` | no proactive messages for this event |
  | `Skip next reminder` | consumes the next scheduled checkpoint without sending |
  | `Force report now` | runs the insight cycle on the next tick |
  | `Suppress rule` | disables one named rule for this event |

- **Reconcile cadence is decoupled from the tick.** Rules evaluate against local state every
  minute; Notion is read and written every 5-10 minutes.
- **A `/status` command in WhatsApp** returns the same summary in-channel. Cheapest transparency
  available and it needs no Notion round-trip.

## Consequences

**Easier:** dedupe and baselines become ordinary SQL. The chapter can see what Anya believes and
correct her without a developer. Notion API usage stays well inside rate limits.

**Harder:** there are now two representations, so the reconcile path must be written carefully —
it is the one place drift can appear. Mitigate by making the mirror strictly derived: Anya
overwrites status fields wholesale on each reconcile and never merges them.

**Committed to:** overrides are a fixed, small vocabulary. Anyone wanting a new lever adds an
override field and the code to honour it — not a free-text instruction field. Free-text control
surfaces invite prompt injection from a group anyone can be added to.

**This does not contradict "Notion owns tasks."** Tasks remain in Notion and Anya never writes
them. What is local is *event lifecycle state*, which Notion was never the source of.

## Alternatives considered

**Event is a Notion row; no local entity.** Rejected for the three constraints above — dedupe,
baselines, and foreign keys all require local storage.

**All state in Postgres, no Notion mirror.** Rejected on product grounds: invisible bot state
erodes trust, and the only recourse when Anya is wrong would be asking a developer.

**Let humans edit machine state directly in Notion.** Rejected: editing "checkpoints fired"
corrupts dedupe and would let a well-meaning organiser cause duplicate or missing messages. The
state/intent split exists precisely to make that impossible.
