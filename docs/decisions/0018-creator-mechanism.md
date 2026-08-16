# 0018. Creator: a real, config-based authority tier above the organiser DM

- **Status:** accepted
- **Date:** 2026-08-16

## Context

`organizations.creatorContacts` already existed before this decision — a per-org list of phone
numbers that earned someone the "Creator" honorific in `agent/context.ts` and a mention-free DM
trigger bypass in `handle-message.ts`'s `isFromCreatorContact`. Its own doc comment was explicit
that it granted nothing: "never a capability."

The operator rejected that, verbatim: *"Creators should not be a cosmetic role... Creators should
be at the top of the organizer. Whatever the organizer can do, the creator can also do it, and the
creator will, in fact, even have some privileges... the creator will be the pinnacle power and can
be even above the organizer, because at the end of the day, the creator is the one who is creating
this."* Also: *"the creator can, in fact, manage roles, just like the organizer."*

Investigating what "above the organizer" could concretely mean surfaced a real, independently
verified gap in `tools/roles/server.ts`'s `checkAuthority` and `identity/role-authority.ts`: the
organiser DM (`config.whatsapp.organiserDmJid`, `identity/access.ts`'s unconditional
`CAPABILITY_KEYS` bypass) holds every capability, including `manage_roles` — but
`loadBestRankForDomain` resolves a rank from `role_grants`, and the organiser DM has no
`role_grants` row of its own (it was never granted a tier; it bypasses the grants table entirely).
`canAssignRank(null, targetRank)` always returns `false`. **The organiser DM structurally cannot
grant the very first role tier through chat, in a fresh organization** — holding `manage_roles`
capability alone isn't sufficient, since the rank check is a second, independent gate `checkAuthority`
applies on top of it. This was true before this decision and remains true for the organiser DM
after it — deliberately not fixed for that JID specifically, since "above the organiser" only makes
sense if the organiser doesn't already have the same immunity.

## Decision

A new, additive config field — `config.whatsapp.creatorJids` (`ANYA_CREATOR_JIDS`, comma-separated
JIDs) — gets two things, not one:

1. The identical unconditional `CAPABILITY_KEYS` bypass the organiser DM gets
   (`identity/access.ts`'s `resolveAccess`, same `if` branch, `isFromCreatorJid ||
   isFromOrganiserDm`).
2. **Additionally**, immunity from `tools/roles/server.ts`'s rank check specifically —
   `checkAuthority`'s new `callerIsCreator` parameter short-circuits to `{ ok: true }` before either
   the capability check or the rank check runs. This is the concrete, verifiable meaning of "above
   the organizer": a creator can assign the very first role tier in a fresh organization (including
   ranking above themselves), which nothing else in this codebase — including the organiser DM —
   can currently do through chat.

Threaded end to end: `AgentTurnInput.isCreator` (carried separately from `capabilities` — see that
field's own doc comment for why a boolean flag is necessary even though a creator's capability set
already contains `manage_roles`) → `turn.ts`'s `startRolesToolServer({ callerIsCreator:
input.isCreator })` → `RolesToolServerInput.callerIsCreator` → both `grant_role` and `revoke_role`'s
`checkAuthority` calls.

`organizations.creatorContacts` is **unchanged** — kept as a separate, deliberately non-overlapping
mechanism. A phone number earning the "Creator" honorific in conversation says nothing about what
that person may *do*; collapsing the two would have silently handed real authority (rank immunity,
full capabilities) to whoever a prior, purely cosmetic decision happened to name, in orgs that
never intended that. No DB migration: `creatorJids` is config, validated the same defensive way
`organiserDmJid` already is (`src/index.ts`'s `toJid` + `ConfigError` on an invalid entry), so it
keeps working even before an organization is seeded or the grants table is empty or misconfigured —
the same reason the organiser DM bypass is config-based rather than grants-based in the first
place.

## Consequences

**Easier:** a chapter can name its actual founders/leads as creators once, in `.env`, and they
immediately have working chat-driven role-granting authority from the very first message — no
bootstrapping dance, no manually inserting a `role_grants` row by hand against the database before
the system is usable. Solves the exact case the operator named: assigning who the "org lead" is,
through chat, in a fresh deployment.

**Harder, and accepted knowingly:**

- **A creator's rank immunity is permanent and unconditional, by config** — there is no chat-driven
  way to grant or revoke creator status; it is set once, by whoever controls `.env` on the deployed
  VM, matching the exact same trust model `ANYA_ORGANISER_DM_JID` already uses. This is deliberately
  a stronger, less flexible mechanism than a role tier — a role tier can be re-ranked or revoked
  through chat (plan 0001's deferred R23-R32 aside); creator status cannot be, by design, since it
  exists specifically to be the trust anchor nothing else can bootstrap from.
- **`checkAuthority`'s creator bypass has no target-domain check at all** — unlike the ordinary
  rank-check path (which still re-resolves authority against the action's own named target, plan
  0001's R10 — not ADR 0013, which this originally miscited; R10 lives in
  `docs/plans/0001-unified-scope-model.md`'s "Solving R10" section, same as `tools/roles/server.ts`'s
  own existing code comment already correctly cites), a creator's grant/revoke succeeds against any
  domain unconditionally. This mirrors
  the organiser DM's own existing unconditional capability bypass rather than introducing a new,
  narrower kind of trust.
- **`add_or_update_member` was not touched** — it has no rank check to bypass (member onboarding
  isn't gated by rank at all, only by the `manage_roles` capability every creator/organiser already
  holds), so no separate creator-specific change was needed there.
- **Correction, found during code review after this ADR was first written**: the Context section
  above attributes the organiser DM's block solely to `canAssignRank(null, targetRank)` returning
  `false` (the rank check). Tracing `checkAuthority` directly shows its *capability* check,
  immediately above the rank check, also independently fails for the organiser DM —
  `resolveCapabilities` there re-derives `manage_roles` strictly from this JID's own `role_grants`
  rows, with no knowledge of `identity/access.ts`'s config-based bypass, and the organiser DM has no
  `role_grants` row to satisfy it either. So the organiser DM is actually refused at the capability
  check, before the rank check this document describes is ever reached. This does not change the
  fix itself — `checkAuthority`'s creator bypass was already written to skip *both* checks, not just
  the rank one — but this document's own explanation of *why* the organiser DM's pre-existing gap
  exists was incomplete, and is corrected here so a future reader doesn't reach for a rank-only fix
  (e.g. only patching `loadBestRankForDomain`) for some new elevated identity and ship a silent
  no-op, still blocked at the capability check exactly as the organiser DM is today.

**Verified live**, not merely asserted: `tools/roles/server.live.test.ts`'s new test grants
`top_lead` — the most senior tier in the fixture — as a caller (`web3Lead`) who otherwise holds only
`domain_lead`, and the grant is durably recorded in the database exactly as any other successful
`bulkGrantRole` call would be.

**Correction, found during code review**: this paragraph originally described the *adjacent*
non-creator test in the same file ("denies a domain lead granting top_lead") as "identical... only
the flag differs" — that overstates it. The two calls target different people, seeded differently:
the adjacent test targets "Nobody Yet", a name never inserted into `directoryProfiles` anywhere in
this file, so — as that test's own comment already concedes ("resolves the target-not-found refusal
first... OR the rank refusal") — its denial may come from `resolveTargetAndAuthority`'s
target-not-found path, never reaching `checkAuthority`'s rank check at all; the new creator test
instead inserts a real `directoryProfiles` row for its own target immediately before the call,
specifically so the call *does* reach `checkAuthority`. No test in this file demonstrates the
reverse of the *same*, target-resolved call — `callerIsCreator: false` denied by the rank check
specifically, `callerIsCreator: true` allowed — which is the narrower, fully isolated proof this
paragraph originally implied existed. What live-testing does establish here, and did not previously
hold for any call path in this codebase: a creator's `grant_role` call, naming a tier above what any
rank check would permit a `domain_lead` to assign, succeeds end-to-end and is durably recorded.

## Alternatives considered

**Extending `ANYA_ORGANISER_DM_JID` itself with rank immunity**, rather than introducing a separate
tier above it — rejected because the operator was explicit that a creator should be *above* the
organiser, not merely equal to it, and because the organiser DM's job (a personal, single-JID admin
DM) is a materially different concept from "the person(s) who founded this chapter." Conflating them
would also have made the bootstrapping fix silently apply to every existing deployment's organiser
DM the moment this shipped, changing behavior nobody asked to change for that JID specifically.

**Reusing `organizations.creatorContacts`** for the new authority, instead of a new config field —
rejected: that column is per-organization DB data (seeded via `organization-profile.ts`, editable
without redeploying), while the trust this decision grants is closer in kind to
`ANYA_ORGANISER_DM_JID` — a small, rarely-changed, deploy-time trust anchor that must work before an
organization is even seeded. Reusing the DB column would also have retroactively turned an existing,
explicitly "never a capability" field into a real capability grant for every already-configured org,
without anyone having reviewed that org's `creatorContacts` list with that new stake in mind.

**A DB-backed `is_creator` flag on `directory_profiles`**, settable through chat like a role grant —
considered and rejected for the same reason a creator can't self-bootstrap from `role_grants`: a
DB-backed flag needs someone with authority to set it, which begs the exact bootstrapping question
this decision exists to answer. Config, not a database row, is the only thing that can be trusted
before the rest of the system has any authority structure at all.
