# 0013. Multi-group support and an extensible trigger-rule pipeline

- **Status:** accepted
- **Date:** 2026-08-11

## Context

Two gaps surfaced together from a real deployment shape: a chapter runs Anya in more than one
WhatsApp group (a cross-domain leadership group, several separate domain groups — Web3, PR,
Design, Creative/Media — and a broad "GDG members" group), not the single `WHATSAPP_GROUP_JID`
this project assumed until now. Separately, requiring an explicit `@mention` or command for every
single reply was judged too rigid: people should be able to talk *about* Anya, or ask something
she could answer, without always tagging her — but evaluating every group message against a paid
classifier was explicitly rejected as a real cost risk during a busy conversation.

Both were reasoned through together because the second one only matters *per group* (a message's
domain and audience context come from which group it's in), and because the resulting design —
an ordered, extensible rule pipeline — was explicitly requested as its own property ("make it very
easy to add more rules"), not just a one-off feature.

## Decision

### 1. `chapter_groups` replaces a single `WHATSAPP_GROUP_JID`

A new table (migration `0006`), seeded the same way `domains`/`role_tiers` already are — one row
per organization per group, via `OrganizationProfile.groups` (`identity/organization-profile.ts`).
Each group carries:

- `domainId` — `null` for an org-wide group (leadership, the general members group); non-null
  scopes it to one domain (a "Web3" group). Threaded into `identity/access.ts`'s already-existing
  `domainId?: string` parameter on `resolveAccess` — that hook existed before this ADR
  (`identity/capabilities.ts`'s `resolveCapabilities` already supported domain scoping for a
  *future* domain-tagged action) but nothing ever populated it until now.
- `audienceTiers` — presentation-only tone context (`agent/context.ts`'s new `groupContextBlock`),
  never an access check. WhatsApp group membership is the real access control; a person's actual
  capabilities always come from their own `role_grants`, regardless of what a group's expected
  audience says.

`WHATSAPP_GROUP_JID` still works, additively — a fresh deployment needs it for initial group-JID
discovery before `pnpm seed:org` has ever run (nothing in `chapter_groups` to read yet with no
organization seeded). Once an organization exists, `chapter_groups` is the real source of truth;
the env var becomes one more org-wide group if set, never a replacement for the table.

Group participant sync (`identity/sync.ts`) now runs per configured group, not just one — each
group's own WhatsApp admin flags matter for the same reason the original single-group version
tracked them.

**Amendment (2026-08-13): `groups` is the complete desired set, and the seed converges on it.**
As first written, `seedOrganizationProfile` upserted groups the same way it upserts `domains` and
`role_tiers` — additively. Removing a group from a profile and re-running `pnpm seed:org` therefore
left the `chapter_groups` row behind, and `identity/groups.ts` loads every row it finds, so Anya
went on answering (and syncing participants) in a group the profile no longer mentioned, silently
and with no remedy short of hand-editing the database. The seed now deletes any row for the
organization whose JID is absent from `profile.groups`, and `scripts/seed-organization.ts` names
each removal in its output. Two deliberate boundaries on that:

- An **omitted** `groups` key means "don't manage groups here" and touches nothing; only an
  explicit array — `[]` included — converges. Conflating the two would let a pre-ADR-0013 profile
  wipe every group, which is a worse failure than the one being fixed.
- `domains` and `role_tiers` deliberately keep the additive behaviour. They are referenced by
  `role_grants` and `directory_profiles`, so deleting one cascades into people's real permissions;
  that stays an explicit human act, and making it implicit needs its own decision.

### 2. An ordered, extensible trigger-rule pipeline (`agent/triggers.ts`)

The organiser DM keeps its original bare trigger (`identity/trigger.ts`'s `isTriggered` — mention
or command) unchanged; it has no "tag her explicitly" convention to relax in the first place. A
*group* message now runs an ordered list of `TriggerRule`s — first one to return a verdict (not
`null`) wins:

1. **`mentionOrCommandRule`** — the original hard trigger, always first, zero cost, reproduces
   exactly today's behaviour on its own.
2. **`createNameKeywordRule("anya")`** (on by default) — free: does the message text say her name
   at all, no @mention entity required. No classifier call, so not subject to the volume cap
   below.
3. **`createRelevanceClassifierRule`** (off by default — `ANYA_RELEVANCE_ENABLED`) — the paid
   rule: a Haiku-based relevance score (`agent/relevance.ts`, mirrors `confirmation.ts`'s
   classifier shape exactly — `messages.parse` + `zodOutputFormat`, fail-safe to score 0 on any
   error) for a message every earlier free rule passed on.

Adding a rule means writing one function of `TriggerRule`'s shape and appending it to the list
`agent/triggers.ts`'s `buildGroupTriggerSetup` composes from config — nothing in
`handle-message.ts` needs to change, by design.

### 3. Two independent cost controls on the paid rule, not one

Requested directly, and treated as two separate, composable mechanisms rather than one knob:

- **Per-chat cooldown** (`RelevanceGate`'s `cooldownMs`): after the classifier rule fires once in a
  chat, it won't fire again for a configured window, regardless of score — stops a single
  fast-moving conversation from triggering three turns in a row just because each message
  individually cleared the threshold.
- **Volume-based skip** (`agent/message-volume.ts`'s `MessageVolumeTracker`, consulted inside
  `createRelevanceClassifierRule`): above a configured number of messages in a trailing window for
  one chat, the classifier rule is skipped *entirely* — not cooled down, never called at all — the
  direct answer to "an intense message session shouldn't spam the classifier." During a volume
  spike, a group falls back to the free rules only (tag, name, command); nothing about that is a
  silent behaviour change to notice later, since `ANYA_RELEVANCE_ENABLED` is off by default and a
  deployment that turns it on gets this ceiling automatically.

The volume tracker is a separate, reusable module deliberately — "how busy is this chat right now"
is a question a future rule might also want to ask, not something owned exclusively by the
classifier rule.

### 4. Core Architectural Rule #6, amended, not violated

The original rule ("Anya only opens an agent session on mention or command prefix — never on
every group message") is relaxed to: *every group message still gets at most one free,
deterministic check (rules 1-2) before a session opens; a paid check (rule 3) is opt-in, threshold-
gated, cooldown-gated, and volume-capped.* Core Rule #1 ("the decision to speak is deterministic
code; the model only writes the words") is untouched — the classifier only ever produces a score;
`RelevanceGate.evaluate`'s threshold comparison is the actual decision, plain code, same role a
tool result already plays elsewhere in this pipeline. The classifier call happens *before* any
session exists and never itself sends a reply.

### 5. `@anthropic-ai/sdk` import allowlist, extended by one file

`agent/relevance.ts` calls the Anthropic SDK directly, same as `confirmation.ts` already does —
added to `.oxlintrc.json`'s `no-restricted-imports` allowlist alongside it. A considered, recorded
addition (`agents/conventions/vendor-adapters.md` rule 1), not a silent widening: this is the
second and, for now, last direct classifier caller in `agent/`.

## Consequences

**Easier**: a chapter with any number of groups, any mix of domain-scoped and org-wide, is
representable without a code change — just an `OrganizationProfile.groups` entry per group. Adding
a third, fourth, or fifth trigger rule (e.g. "is this a reply to Anya's own last message,"
threaded conversation context permitting) is one function plus one line in
`buildGroupTriggerSetup`, not a `handle-message.ts` change.

**Harder / still open**: `RelevanceGate`'s cooldown state and `MessageVolumeTracker`'s window state
are both in-memory, acceptable under ADR 0008's one-Anya-per-org, single-process model but not
shared across a future multi-instance deployment — flagged in both modules' doc comments, not
silently assumed away. The name-keyword rule matches "anya" as a literal word boundary; it does not
attempt to catch misspellings, transliteration, or a nickname a chapter might actually use for her
— revisit if that turns out to matter in practice. Every un-mentioned group message now sends its
full text to the classifier when the paid rule is on — a real, if bounded, increase in what leaves
the process compared to only-tagged-messages-ever-get-a-model-call; stated plainly since
`ANYA_RELEVANCE_ENABLED` defaults to off specifically so this is an opt-in expansion, not an
inherited one.

## Alternatives considered

**Passive listening with no cost control at all.** Rejected outright — the entire reason this ADR
treats cooldown and volume-capping as two separate, load-bearing mechanisms rather than a nice-to-
have is that a real, busy GDG group chat was the explicit motivating case for needing them.

**A single combined "trigger score" instead of an ordered rule list.** Rejected: collapsing
mention/command, name-keyword, and the classifier into one scoring function would make the free
rules pay the same evaluation cost as the paid one, and would make "add a new rule" mean editing
an existing function's internals rather than appending an independent one — directly against what
was asked for ("very easy to add more rules").

**DB-backed cooldown/volume state from the start.** Deferred, not rejected — genuinely unneeded
complexity for a single-process deployment (ADR 0008), and the doc comments on both modules name
this explicitly as the revisit trigger rather than leaving it undiscoverable.
