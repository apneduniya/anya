# 0019. Capability catalog cleanup: remove 6 dead keys, rename `event_admin` to `organiser_scope`

- **Status:** accepted
- **Date:** 2026-08-18

## Context

The operator asked, verbatim, for a table of every `CapabilityKey`: *"what capabilities we have -
what role each of the capabilities gets - how it was before - how it is right now - what your
honest opinion is that each role should get that capability... I don't think we even need public
social notion write and all, because that is part of what we say MCP is."* Building that table
honestly required checking each key against the actual running code, not its own catalog
description — and that check (2026-08-16, `agents/architecture/permissions-and-intents.md`'s own
audit note) found 6 of the 12 keys were referenced **nowhere outside their own definitions**:

| Key | Why it was dead |
|---|---|
| `ask_status` | No tool anywhere reads it |
| `ask_own_memory` | `whatdoyouknow`/`forget` are mounted for everyone unconditionally (`agents/architecture/memory.md`: "if a person cannot inspect their own record, the record should not exist") — this key never gated anything |
| `ask_insight_summary` / `ask_insight_full` | Named the `insights/` feature, removed entirely 2026-08-14, never wired to a writer |
| `notion_write` | Named a per-vendor MCP server from before ADR 0016; task-app access today is decided per Pipedream connection (`tools/pipedream/scope.ts`), never by this key |
| `publish_social` | Same story as `notion_write` — social-platform access is a Pipedream connection's own scope, not a capability grant |

The operator's own instinct was correct before the audit even ran: *"that is part of what we say
MCP is... let's not divide MCPs into another capability, otherwise this will just confuse anya
more."* The audit confirmed it as fact rather than instinct — these six keys looked like real,
reviewed permissions in a seed profile, but nothing anywhere consulted them, which is a worse state
than not having the key at all: it invites the exact false confidence ("she has `ask_status`, so she
must report status correctly") this catalog exists to prevent.

Separately, the operator raised `event_admin` specifically: *"I feel that the event admin doesn't
make much sense because I can say to Anya, 'Anya, can you understand that this event is going to
happen?' She can just keep it in her mind or say it in her memory, in the archive... she can also
write it down or note it down in her wiki, right?... Just confirm this once. Not from the docs, but
[verify] it for your[self]."* Verified directly against the code (not the key's own — already
partially corrected — doc comment): `event_admin`'s **only** real effect, across every call site in
the codebase, is feeding `isOrganiser` into `scope/visible.ts`'s `case "organisers"` (memory) and the
identical flag into `canAccessWorkspace` (workspace). No event-lifecycle tool — change dates, cancel,
override a proactive rule — exists anywhere in `tools/`, `agent/`, or `scheduler/`, and none ever
has. The operator's read was right: whatever "administer an event" means informally is already
covered by memory, the archive, and workspace notes, none of which need this or any other capability
to exist. The key's real job was never event administration; it was organiser-scope memory/workspace
visibility, mis-named since it was first written.

## Decision

**Remove the 6 dead keys outright** from `CAPABILITY_KEYS` (`src/identity/capabilities.ts`), every
seed profile that granted them (`src/identity/organizations/{chapter,gdg.example}.ts`,
`src/transport/mock/fixtures.ts`), and every test that referenced them by name (adjusted to use a
surviving key where the test's actual point was domain-scoping or org-wide-grant behavior, unrelated
to which specific key was involved).

**Rename `event_admin` to `organiser_scope`.** Same key, same effect, same call sites
(`scope/types.ts`'s `Asker.isOrganiser`, `memory/repository.ts`'s `RecallAsker.isOrganiser`,
`workspace/access.ts`'s `canAccessWorkspace`, `agent/turn.ts`'s four `isOrganiser` derivations) — a
pure rename, not a behavior change. The description travels with it: "counts as the organiser role
for memory and workspace visibility," nothing about events.

Left alone, deliberately: `memory_promote`, `ask_rapport_memory`, `manage_roles`, `ask_chat_history`,
`use_shell` — all five are checked at a real call site, verified the same way the six removed keys
were verified dead.

## Consequences

**Easier:** the catalog now says exactly what it does. A seed profile granting `organiser_scope`,
`memory_promote`, `ask_rapport_memory`, `manage_roles`, `ask_chat_history`, or `use_shell` is
granting something real; there is no sixth or twelfth key that looks equally real but silently does
nothing. `buildCapabilitySummaryBlock` (`agent/context.ts`) — the per-turn "what you can actually do"
block the model reads — no longer needs a paragraph explaining which keys it deliberately excludes
and why; there is nothing left to exclude.

**Harder, and accepted knowingly:**

- **No migration path for a seed profile that still references a removed key.** `resolveCapabilities`
  already silently drops unrecognised keys (`isCapabilityKey`'s existing fail-safe, exercised by
  `capabilities.live.test.ts`'s own "drops an unrecognised capability key" case) — a profile that
  still sets `ask_status: true` after this change simply grants nothing for that line, with no error
  raised. This is the same posture the catalog already had for *any* stale key (a config drift
  degrading permissions rather than crashing), not a new risk this decision introduces.
- **`event_admin` as a name is gone from every real seed profile, but not from history.** Past ADRs,
  plan documents, and this decision's own Context section still say `event_admin` where they are
  describing what was true before 2026-08-18 — not rewritten, per this codebase's own convention of
  correcting living docs (AGENTS.md, `agents/architecture/*.md`) while leaving dated decision records
  as accurate snapshots of their own time.
- **If task-tracking or social-platform access ever needs a capability-level gate again** (distinct
  from "did this person connect an app," which Pipedream's own connection scope already governs),
  it needs a fresh key with a fresh, verified real call site — not a resurrection of `notion_write`/
  `publish_social`, which never had one.

**Verified, not merely asserted:** `pnpm exec tsc --noEmit` clean after every rename/removal (the
type system enforces that no dead literal string survives anywhere `CapabilityKey` is used);
`pnpm test` full suite passing; the three affected live suites
(`identity/capabilities.live.test.ts`, `identity/seed-profile.live.test.ts`,
`transport/mock/fixtures.live.test.ts`) re-run against real Postgres after the edits, all passing.

## Alternatives considered

**Keep the six keys as documented-but-inert**, on the theory that a future feature might want them —
rejected: an org profile author reading `notion_write: true` today has no way to tell, from the
catalog alone, that it does nothing, and "it might be useful later" describes every capability that
was ever removed from any system. If task-board or social-platform access ever needs a real
capability-level gate again, the correct move is a new key reviewed against what actually needs
gating then, not reviving a name whose last real call site predates ADR 0016.

**Rename `event_admin` to something narrower than `organiser_scope`**, e.g. `memory_organiser` — 
considered and rejected because the identical flag also gates workspace visibility
(`canAccessWorkspace`), not only memory; a name naming one of its two real effects would be as
misleading in the other direction as the original name was.

**Leave `event_admin`'s name alone and only fix its description** — this had already been tried once
(2026-08-16, the previous audit) and demonstrably didn't work: the corrected description sat directly
above the still-misleading key name in the same file, and the wrong "change event dates, cancel,
override a proactive rule" framing had *already* propagated into `agent/context.ts`'s live,
model-facing prompt text and `agents/architecture/memory.md`'s explanation, verified still present
immediately before this ADR. A description fix that the name itself keeps contradicting doesn't
survive copy-paste into a new file the way this decision's rename does.
