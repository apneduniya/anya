# 0015. One visibility vocabulary (`src/scope/`) for every resource, plus grants layered on top

- **Status:** accepted
- **Date:** 2026-08-12

## Context

Before this decision, "who can see this" was answered three separate times, by hand, in three
files, and had already drifted:

- `memory/repository.ts` scoped an organiser to `scope = "private"` rows only.
- `archive/repository.ts` gave an organiser an entirely unfiltered full-text search over every DM —
  a materially broader read than memory's own rule, for no stated reason (finding D3).
- `defaultScope(isGroup)` returned the bare string `"group"`, with no group identifier attached at
  all — a fact stated in one WhatsApp group was recallable from every other group, and by any
  DM-only contact (finding D1, the most serious of the pre-existing bugs this decision fixes).
- No promote/share path existed anywhere (`memory_promote` was a cataloged capability with nothing
  behind it — finding D4), and no named-person sharing existed at all (finding D5).

The root cause named for all of it: *"the visibility predicate is written three times and must
stay in sync by hand"* (finding D7). Three hand-written copies of the same rule is exactly the
condition under which one silently diverges from the other two, which had already happened twice
(D1, D3) before anyone was looking for it on purpose.

## Decision

One module, `src/scope/`, owns the entire visibility vocabulary, and every other module — memory,
archive, Pipedream connections, standing automations — reasons about audience through it rather
than its own predicate:

- **`TurnScope`** (`scope/types.ts`) — where a message arrived (`dm` or `group:<jid>`), derived
  once by `deriveTurnScope` (`scope/derive.ts:36-45`) from the chat itself, never asserted by the
  sender.
- **`ResourceScope`** — a row's base audience: `private:<ownerJid>`, `group:<jid>` (now carrying
  *which* group — the direct fix for D1), `organisers` (derived from the `event_admin` capability,
  never an enumerated list — so it self-maintains as tiers change), or `internal` (no human
  audience at all, excluded even from self-inspection).
- **`GrantSubject`** — who a *share* names on top of a base scope: `person`, `role`, or `group`.
  Sharing is deliberately never a base scope of its own — if it were, every ad-hoc "share with A
  and B" combination would be a distinct scope, making the number of live sandboxes combinatorial
  in sharing habits. As grants, sandboxes stay bounded to owners and configured groups; a
  `role`-subject grant additionally self-maintains as people are promoted or demoted, which an
  enumerated list of JIDs cannot do.
- **`visibleTo`** (`scope/visible.ts:82-89`) is the one predicate every scoped read now calls,
  composed of two independently-necessary checks discovered partway through this work: `isEntitled`
  ("may this person know it") and `roomAllows` ("may it be said in this specific room"). Every
  design considered before this split checked only the first — entitlement never implied the
  second, and conflating them would have let a private grant to one person widen what could be
  *said* in a room that person merely happens to be in.
- **`insertGrant`** (`scope/grants.ts:196-226`) is the one function every share writes through —
  `scope_grants`, a table polymorphic over `resourceKind: "memory" | "message"`, so the same
  mechanism governs message visibility, not memory alone. The widen-to-a-group-you're-not-in
  attenuation rule (you cannot grant access into a group you do not yourself belong to) lives in a
  separate pure decision function, `canShare` (`scope/grants.ts:130-176`); `insertGrant` itself is
  an unconditional write, and the rule is enforced by call order — the one production call site
  (`shareMemory`, `scope/share.ts:232-248`) only calls `insertGrant` after `canShare` returns
  `allowed`. This is stated precisely rather than claiming `insertGrant` enforces the rule itself,
  which it does not.
- **Scope is a sandbox boundary, not a person-to-person one.** Everyone inside a scope is equally
  trusted with respect to it; cross-scope containment is real, intra-scope containment does not
  exist and is not implied by anything here.
- **Scope and capability are orthogonal.** Scope answers "who may see this row"; capability answers
  "may this session call this tool at all." Neither substitutes for the other.

## Consequences

**Easier:** cross-group sharing needs no new mechanism (`GrantSubject: {kind: "group"}` on any
resource); a role-tier promotion or demotion automatically widens or narrows every
`role`-subject grant that referenced it, with no re-grant step; "who can currently see this" became
answerable for the first time (`describeAudience`, `scope/audience.ts`); the same vocabulary and
the same `canShare`-style attenuation check are reused verbatim by `tools/connections/`'s
`canWidenConnectionScope` and `tools/automations/`'s share-target resolution, rather than each
reinventing the rule.

**Harder, and named rather than hidden:** a scope is a trust boundary, not a per-person one — once
a shell/exec primitive exists inside a scope (still unbuilt), anyone who can reach it can read
everything else in that scope, Creator or not. Someone pasting another person's private DM content
into a group is undecidable by this model (`∅` in the plan's own case table) — an inherent limit of
the write path, not a bug. A role tier's `onDelete: cascade` on `role_grants` means deleting a tier
silently deletes every grant it produced with no audit trail — flagged as needing a soft delete
before any tier-deletion tool ships, not yet built.

**A concrete bug this decision's own build caught, worth recording:** the first version of the
grants query used `= ANY(${array})` directly, which silently mis-rendered for a one-element array
(became a scalar comparison) and threw a syntax error for an empty array — invisible to
`tsc`/`oxlint`/366 passing unit tests, caught only once a live-Postgres test exercised it. The
operating rule that produced: a visibility predicate is not believed correct until a live test has
seen it admit a row it previously refused.

**Genuinely open, not resolved by this ADR:** the mock walkthrough that followed this build found
the write-confirmation gate itself was not gating anything (`--allowedTools` pre-approved every
write tool, including `share` and `forget`, bypassing the permission handler entirely) — a defect
in the layer *below* this one, fixed separately, but proof that this model's guarantees are only as
real as the enforcement code that actually calls `visibleTo`/`canShare`, not the vocabulary alone.
A de-configured group's members keep their existing grants (`grantedToAsker` never consults
`chapter_groups`) — accepted as a known gap needing a decision, not silently patched.

## Alternatives considered

**Named-people sharing as its own base scope**, rather than a grant layered on top — rejected for
the combinatorial-sandbox reason above.

**Deriving a role-tier grant automatically from group membership** ("anyone in this group is a
`core` member") — rejected: it fails the moment anyone who can add a person to a WhatsApp group can
thereby mint a capability tier, which is a strictly larger privilege than the membership itself
implies.

**Allowing a role assignment at an equal rank**, not just strictly below — recommended at one point
during this work, then overridden by the operator in favour of Discord's stricter rule (strictly
below only), which is what shipped.

**An "operation axis" (read/write) bolted onto scope for MCP account access** — considered for the
Pipedream connection model that scope/ was later reused for, and rejected in favour of a
narrow-scope connection plus a derived, independently-scoped artifact: an operation axis would need
to classify every tool of every server, depend on MCP annotations the spec itself calls hints, and
still leave a shared credential reachable from a broad scope regardless.

**Composio as the vendor behind third-party account access** — decided 2026-08-12 as part of this
same work, then superseded one day later by Pipedream (docs/decisions/0016) once Composio's own
documented mitigation for a tool's read/write status turned out to be a prompt string, not a
machine-checkable signal — "a prompt is not a boundary."
