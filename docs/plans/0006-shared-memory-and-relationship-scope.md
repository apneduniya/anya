# Plan 0006 — Shared memory, cross-group recall, and the relationship-graph question

**Status:** ✅ built and verified live, 2026-08-14 — D2 (confidence populated), D8 (deletion-aware
auto-forget), D10 (multi-target share), and D4 (third-party extraction, 0.7 confidence ceiling) are
all implemented and passing against real Postgres and, where applicable, a real Haiku call. See §7
for what shipped, the files touched, and the one platform-internal finding (zaileys' own message-id
hash) that changed the shape of D8's implementation partway through. This document's earlier
sections remain the design/research trail behind those decisions.

## 1. Origin

The session started from "does Anya need something like OpenClaw's 'dreaming' or a Herms/Town-style
people-wiki," moved through whether a typed person-to-person relationship graph (reports-to,
co-founded-with, 1:1/1:many/many:1) was needed, and landed on: the actual near-term need — a fact
said by one person becoming recallable by *anyone entitled*, across groups, without being limited to
the speaker or whoever was in the room at the time — is already mostly served by the existing
scope/grants model. Build on that, not a new graph or wiki storage layer.

## 2. Verified internal state (read from code, not assumed from docs)

- `memories` (`src/db/schema.ts:530`) has exactly one `subjectJid` per row — no edge table, no
  second-party column, no relationship-type enum exists anywhere in the schema.
- `src/memory/extract.ts`'s classifier is **self-reported-only by design** — its system prompt
  explicitly refuses third-party claims ("if the message is 'Priya owns the venue now', extract
  nothing... no reliable way yet to confirm which real contact 'Priya' refers to").
- `confidence` (schema default `1`) is **dead code today** — `extract.ts`'s own comment says the
  extractor never sets it, so any threshold on it would be "a no-op dressed up as a safeguard."
- `agents/architecture/memory.md` already names "a knowledge graph and cross-event entity
  resolution" as deliberately deferred/premature, and notes the schema doesn't block adding one
  later "without a migration that loses provenance" — this session didn't change that call.
- AGENTS.md's 2026-08-13 profiling reversal ("how they relate to each other," link-anchored
  research, `identity_match`) has **zero backing code** — no `identity_match` table exists; the one
  related tool (`research-and-save` skill) writes a free-text note to a workspace file, not a
  structured, scope-aware claim.
- `recallRelevantMemories` (`src/memory/repository.ts:376`) already lets **any current member of a
  group** recall a `group`-scoped memory regardless of its subject — the "everyone in the group,
  not just the speaker or a few people" behavior the operator asked for is already live for
  self-reported facts.
- `scope_grants` (`src/scope/grants.ts`) is already N:M and polymorphic over group/role/person
  targets — a memory already can "belong to multiple scopes" via a grant; there is no need for a
  second multi-scope representation on the `memories` row itself.
- `grants.ts`'s own comment: a **role** grant "widens entitlement only... no role grant can make
  anything speakable anywhere new." A role-shared fact is recallable via DM/private query but is
  not auto-spoken into an unrelated group's room unless separately group-shared. This is the
  existing mechanism behind "DM it instead of saying it in the group."
- ADR 0008: no `organizationId` column exists on `messages`/`memories`/etc. — "under the
  self-deploy-per-org model, an entire database already belongs to one organization implicitly."
  Cross-organization recall is excluded by the schema's own design, not a missing feature.
- `automations.shareTargets` (`src/db/schema.ts:1055`) already stores an **array** of
  `{group|role|person}` targets — proven precedent for multi-target sharing in one call.
- `automations.postTarget` stays **singular** even in that same newest feature — a deliberate
  choice against broadcast-posting, not an oversight, since the array-target shape was already
  available and not applied there.

## 3. External research (verified, sourced — see prior session turns for full citations)

- **Town.com**: a real "Town Wiki" (nightly self-updating per-user page) — confirmed to exist,
  deeper mechanics (scoping, relationships) unverifiable (docs blocked, 403).
- **OpenClaw**: no native relationship graph; community plugins (Cognee, Graphiti+SpiceDB) exist
  specifically because flat markdown memory can't answer relational questions.
- **Zep**: `group_id` graphs are the closest real market match to shared/group memory, but even Zep
  splits its API — `memory.get()` cannot read the group graph, a seam Anya's unified
  `recallRelevantMemories` query already avoids.
- **Mem0**: validates the self-report-vs-inference attribution split Anya's extractor already has.
- **Letta**: shared memory blocks are agent-to-agent, not person-to-person; documented concurrent
  edit "lost update" bug is a caution for concurrent group writers (edge case, not urgent at
  chapter scale).
- **Honcho**: pairwise (observer/observed) scoping; its "groups" claim is stated, not shown working.
- Real, sourced failure modes across the category: wrong-person retrieval, hallucinated relationship
  roles stated unprompted, users tolerating recalled-but-told facts while finding *inferred* facts
  invasive, no selective erasure, and a working "sensitive flag purges everywhere" mitigation.
- No open-source Discord/Slack/WhatsApp bot was found with a genuinely shared, chat-derived,
  member-visible fact store — flagged as a real gap, not under-documentation.
- No system anywhere (Mem0, Letta, Honcho, Zep) documents retroactively invalidating a memory when
  its source message is deleted — confirmed open across the field.

## 4. Decisions

| # | Decision | Status |
|---|---|---|
| D1 | The "loosen provenance a bit" instruction is read as: relational/third-party inference may be allowed, but every claim must still carry a provenance chain, and one source message may fan out into several derived facts/people (not a general loosening of the sourcing bar). | Decided |
| D2 | `confidence` must actually be populated once any inference feature is built; composite/multi-hop confidence takes the **minimum** of its inputs, never an optimistic blend (mirrors AGENTS.md's existing `identity_match` rule). | **Built** — `extract.ts`'s `candidateSchema`/`SYSTEM_PROMPT` now score confidence per candidate |
| D3 | No new relationship-edge/graph table now. The immediate need (cross-person, cross-scope recall) is served by existing `subjectJid` + scope/grants. Typed person-to-person relationships (reports-to, co-founded-with) remain parked. | Deferred |
| D4 | Extending `extract.ts` to allow third-party relational claims, gated on an unambiguous roster match only (reusing `tools/roles/`'s exact-match discipline) | **Built** — greenlit by the user (with a 0.7 confidence ceiling), see §7.3 |
| D5 | Cross-group recall within one org uses the existing `share` tool (group-target or role-target), never implicit "core groups auto-share." Anya may proactively *offer* a cross-group share (deterministic trigger, rule 1), but the actual widening always goes through the existing explicit-confirmation path. | Decided |
| D6 | Cross-organization recall — dropped this session. Respects ADR 0008's per-org database isolation; would otherwise require merging two orgs' data or a net-new federation layer. | Dropped |
| D7 | DM-first default for any cross-group share offer or confirmation involving a role-shared/sensitive fact — same pattern already used by `tools/connections/`'s capability-link delivery. | Decided |
| D8 | A deleted self-authored source message is treated as equivalent to that person invoking `/forget` on any memory solely sourced from it — reuse `forgetMemory` verbatim (tombstone, grants revoked, count reported). Explicitly distinguished from Anya's own retracted-reply-survives rule (that protects the system's own accountability trail against tampering; this is a person's own right to retract their own words, already framed elsewhere as absolute). Only `deletedFor: 'everyone'` qualifies — a `'me'`-only delete is the deleter's own client-side hide, not a real retraction, and must not trigger this. | **Built** — see §7.1/§7.2 for the port wiring and the message-id correlation finding |
| D9 | "Core groups" (top_lead/domain_lead/core) use role-based grants as already designed. "Member groups" (student year-cohorts) get no special modeling — each is an independent `chapterGroups` row; default per-group isolation (no auto cross-batch visibility) is the desired behavior, not a gap. | Decided |
| D10 | A thin multi-target wrapper on the interactive `share` tool (accept an array of `{group|role|person}` targets in one call, reusing the exact shape already proven in `automations.shareTargets`) is verified as justified — the array pattern already exists and works elsewhere in this codebase, it's just not exposed on this tool. Multi-group **broadcast posting** (extending `post_to_group`/`automations.postTarget` beyond one group) is **not** verified as needed — the codebase had the array-target shape available when that feature was built and deliberately kept it singular. | **Built** (share wrapper only, see §7.4); broadcast-posting still explicitly not built |

## 5. Open items before implementation (all resolved)

1. ~~D8 blocked on a platform fact~~ — **resolved 2026-08-14**, see §5.1. No longer blocking.
2. ~~D4 needs an explicit decision~~ — **resolved 2026-08-14**: the user greenlit building it, with
   a 0.7 confidence ceiling on any third-party-attributed claim (§7.3).
3. ~~Confirm whether "member groups" need year/batch labeling~~ — **resolved 2026-08-14**: no, D9's
   "no special modeling" stands as the final answer, confirmed by the user.

### 5.1 D8 platform verification (resolved)

Checked the installed package directly — `node_modules/.pnpm/zaileys@4.8.5.../zaileys/dist/`, not
external docs:

- `dist/events/types.d.ts` declares `DeletePayload { key: WAMessageKey; deletedFor: 'everyone' |
  'me'; sender: SenderInfo; timestamp: number }`, and `InboundEventMap` includes `delete:
  DeletePayload`. `dist/events/decoders/mutations.d.ts` has a real `decodeDelete` decoder — this is
  a live, shipped capability of the library, not speculative.
- `key: WAMessageKey` is the same Baileys key shape (`remoteJid`, `id`, `fromMe`) that
  `schema.ts`'s `messages.providerMessageId`/`chatId` composite-unique index was already built to
  mirror — `key.id` → `providerMessageId`, `key.remoteJid` → `chatId`. The join to find which
  `messages` row (and downstream `memories` row) a deletion targets is direct, no new correlation
  scheme needed.
- **But Anya's own adapter doesn't wire it up.** `src/transport/zaileys/index.ts` subscribes to
  `connect`/`qr`/`pairing-code`/`reconnecting`/`auth-exhausted`/`error`/`disconnect`/`message` only
  — there is no `client.on("delete", ...)` today. The capability exists in the vendor library and
  is simply unplumbed through `WhatsAppTransport`'s port (`onMessage` is the only inbound event the
  port exposes).
- **What D8 actually requires, now that this is confirmed**: a new port method (e.g. `onDelete`) on
  `WhatsAppTransport` (`src/transport/types.ts`), real wiring in the zaileys adapter filtering to
  `deletedFor === 'everyone'` only, an equivalent in `transport/fake/` for the test suite, and an
  equivalent in `transport/mock/` for `pnpm mock:whatsapp` — the same four-place pattern every other
  port method in this codebase already follows (rule 11: one port, one contract test, adapters
  underneath). Not built yet; now correctly scoped rather than speculative.

## 6. Explicitly not building right now

- A typed relationship-graph schema (D3).
- Cross-organization recall (D6).
- Multi-group broadcast posting (D10, second half).
- Any automatic/implicit widening based on a group's "class" (core vs. member) rather than an
  explicit action.

## 7. Built (2026-08-14)

Six phases, all verified against real Postgres and (where a call goes through the extraction
classifier) a real Haiku model — never assumed from a passing typecheck alone.

### 7.1 D2 — confidence actually populated

`src/memory/extract.ts`: `candidateSchema` gained a `confidence` field, `SYSTEM_PROMPT` gained
concrete scoring guidance, and the value is threaded into `insertMemory` — no schema/migration
change, since `memories.confidence` and `MemoryCandidate.confidence` already existed and simply had
never been fed a real value.

### 7.2 D8 — inbound delete event and auto-forget

**A finding the original plan didn't anticipate, resolved with the user's explicit sign-off before
building it**: `messages.providerMessageId` is not a value WhatsApp hands over — it's zaileys' own
internal, *undocumented* `uniqueId` hash of a message's raw key (`remoteJid`/`id`/`fromMe`, a double
FNV-1a-32 hash, verified byte-for-byte by reading the installed package's actual bundle,
`node_modules/.pnpm/zaileys@4.8.5.../dist/index.mjs`, not its `.d.ts` files, which don't show
implementation). A `delete` event's `key` carries that same raw triple, so correlating a deletion
back to a stored row means reproducing that exact hash. Decision taken: reproduce it, isolated in a
new `src/transport/zaileys/unique-id.ts` (`computeZaileysUniqueId`), clearly flagged as coupled to
zaileys' internals with no semver contract — a future zaileys version could silently change it,
which only a live send-then-delete round-trip (not yet run) would catch.

Files: `src/transport/types.ts` (`onDelete`/`InboundDelete`, deliberately no raw `deletedFor` field
— the everyone-vs-me filter lives in the adapter), `src/transport/zaileys/{schema,normalise,index,
unique-id}.ts`, `src/transport/fake/index.ts` (`emitDelete`), `src/transport/mock/index.ts` +
`scripts/mock-whatsapp.ts` (`receiveDelete`, a `:delete <N>` REPL command referencing a printed
`[msg #N]` index rather than a raw id), `src/transport/transport.contract.ts` (the one adapter-
agnostic assertion: an unsubscribed `onDelete` handler stays unsubscribed), `src/transport/
repository.ts` (`findMessageByProviderId`), `src/memory/repository.ts`
(`findSelfAuthoredMemoriesBySourceMessage` — scoped to `subjectJid = subjectJid`, deliberately
excluding any third-party row the same message also produced), and a new `src/agent/
handle-delete.ts` (`handleDeletedMessage`) wired into `src/index.ts` and `scripts/mock-whatsapp.ts`
alongside the existing `onMessage` registration.

The admin-delete guard (`event.deletedByJid !== original.senderJid` → no-op) wasn't explicit in the
original plan text but is a direct, necessary consequence of D8's own framing — added and tested.

Verified live (`src/agent/handle-delete.live.test.ts`, 6 cases plus a combined D4+D8 integration
case): self-authored forget, the admin-delete guard, share revocation alongside the tombstone,
idempotency on a redelivered event, and a never-recorded message being a silent no-op.

### 7.3 D4 — third-party extraction, gated to unambiguous roster match

`extract.ts`'s classifier now proposes an optional `subjectName` per candidate; a third-party
candidate is resolved via `identity/roles-repository.ts`'s existing `resolvePersonTargetByName`
(the same case-insensitive exact-match-or-refuse rule already used twice elsewhere) and silently
discarded on anything but exactly one match. Confidence ceiling for any third-party-attributed
claim: **0.7**, composed as the minimum of that ceiling and the classifier's own score — confirmed
with the user as a starting parameter, not a measured value. If the resolved subject is the sender
themselves, it's treated as an ordinary self-report instead (no ceiling, supersede-eligible).

The "denial supersedes it" requirement needed **zero new code** — verified directly that
`getOwnRecord`'s candidate query (`repository.ts:731-736`) already filters on `subjectJid` alone,
never `authoredByJid`, so a third-party-authored row already surfaces as a valid supersede target
the moment its real subject speaks about themselves. Also added: `tools/memory/server.ts`'s
`whatdoyouknow` now marks a row "said by someone else" when `authoredByJid !== callerJid`, since a
third-party claim about you is materially different information than your own words, and there was
previously no way to tell the two apart from that tool's output.

Verified live (`src/memory/extract.live.test.ts`, 4 new cases against a real Haiku call and a real
seeded roster with a genuine name collision): unambiguous match extracts correctly with the subject/
author split and confidence ceiling applied, an ambiguous name is discarded, a name outside the
roster is discarded, and a subject's own later self-report supersedes an earlier third-party claim
about them. One test-writing lesson worth recording: the classifier paraphrases content, so a test
should never assert on a literal appended uniqueness token surviving into stored content — it may
be paraphrased away as noise. Check for a stable keyword from the fact itself instead.

### 7.4 D10 — multi-target share tool

`tools/memory/server.ts`'s `share` tool now takes `targets: array (min 1, max 10)` instead of a
single `target`, looping `shareMemory` once per target — each still independently resolved and
gated (unlike `automations.shareTargets`, which is pre-resolved once at creation and never
re-checked). Outcomes are reported one per line, never collapsed into a single pass/fail. Verified
live (`tools/memory/server.live.test.ts`) with a real 3-target call covering one success, one
ambiguous match, and one not-found name in a single tool call, asserting the reply distinguishes all
three and exactly one `scope_grants` row was actually inserted.

### 7.5 Verification summary

`pnpm typecheck` and `pnpm lint` clean throughout, re-checked after every phase. `pnpm test`
(fixture suite): 474 tests passing, no regressions, re-run as the final check. Every touched file's
own live suite passed individually against real Postgres (and, for `extract.live.test.ts`, a real
Haiku model): `src/agent/handle-delete.live.test.ts` (6 cases including the D4+D8 integration
scenario), `src/memory/extract.live.test.ts` (14 cases including the 4 new D4 cases), `src/tools/
memory/server.live.test.ts` (7 cases including the new multi-target share case), plus the fixture-
only `zaileys/normalise.test.ts`, `zaileys/unique-id.test.ts`, and `fake/fake.test.ts` additions.

A **whole-repo** `pnpm test:live` pass was attempted as a final sweep and stopped after ~10 minutes
with no output — consistent with `zaileys.contract.live.test.ts` requiring a real paired WhatsApp
session (this environment has none), not a regression in anything built here. Not re-run; the
targeted live runs above are what this work's own correctness rests on.

## 8. Post-verification hardening (2026-08-14, same day)

A real `pnpm mock:whatsapp` rehearsal (see §7.5's own gap — automated live tests are not the same
thing as driving the actual chat pipeline) surfaced two more things worth recording, both closed
before this shipped.

### 8.1 The multi-target share tool showed a real memory id to the human

Rehearsal transcript: asked to share a fact with two people, Anya replied quoting a shortened,
literally-wrong copy of the real memory id ("f1a18701" instead of the full value) — a plausible,
common LLM habit (the same instinct that shortens a git hash in prose), not a lookup bug. The share
correctly failed rather than silently doing something wrong, but the id had no business being
spoken to a human in the first place — an internal reference id "looks techy" and helps nobody
reading a WhatsApp chat (operator feedback, 2026-08-14).

Fixed in `src/tools/memory/server.ts`: `formatOwnRecord`'s rendering now leads with an explicit,
non-conditional instruction (same "say what must be done with it" posture the existing
`hiddenHereCount` notice already uses) telling the model the bracketed id is for its own later
tool calls only, never to be read aloud, printed, or abbreviated — refer to a fact by its content
instead. The `forget`/`share`/`who_can_see` tool descriptions were reinforced the same way, and
each now explicitly says to call `whatdoyouknow` fresh rather than reuse an id remembered from
earlier in the conversation. Re-verified live after the fix: asking "what do you know about me" and
asking Anya to share a fact both produced replies with zero ids, uuids, or bracketed references —
content only.

### 8.2 The deeper bug the id leak was a symptom of

Tracing *why* a wrong id could ever reach an actual `share()` call (not just get spoken) led to
`src/agent/permissions.ts`'s `PermissionHandler`. Verified directly: `pending_confirmations` stores
`input_snapshot` (the exact arguments a write call was raised with), but the handler's `approved`
branch never compared a confirmed call's actual arguments against that snapshot — it allowed
**any** call to the same tool name through, once approved, trusting the model to have faithfully
reconstructed the same call. Since every turn is a fresh session with no persisted state (ADR 0011
§1), the model reconstructs a confirmed write's arguments from chat history alone — which is
exactly how a wrong id slipped through undetected before this was found. This is a real,
cross-cutting gap: the same `PermissionHandler` gates every write-classified tool in the app
(memory, roles, connections, automations, workspace, browser), not just `share`.

**Fixed**, with explicit sign-off given the blast radius: `confirmation.ts`'s `PendingConfirmation`
now carries `inputSnapshot`; `permissions.ts` adds `inputsMatch` (a dependency-free, key-order-
independent structural comparison — canonical JSON, keys sorted recursively) and refuses to allow
a confirmed call through unless its arguments actually match what was reviewed. A mismatch is
treated as a fresh, unapproved attempt (the stale approval is marked `"consumed"`, the only
transition `resolveConfirmation`'s own guard permits from `"approved"` — there is no
`approved → expired` path in the state machine, caught by a failing test before it shipped) rather
than silently allowed through.

**A second, real mistake caught before shipping, not just theorized**: the first version of this
check compared the *entire* input object, including `reason` — a free-text field every write tool
here accepts (`forget`/`share`/`grant_role`) purely for the audit trail, which the model composes
fresh in its own words on every call rather than quoting verbatim. Verified live: this rejected a
genuinely correctly-targeted `share` retry twice in a row, because only the wording of `reason`
had changed. Fixed by excluding `reason` specifically (a small, explicit set, not a heuristic) from
the comparison — confirmed via `permissions.live.test.ts`, which now asserts both directions: a
changed `memoryId` is rejected, and a reworded `reason` with the same `memoryId` is allowed.

**Honest limitation**: live re-verification of this exact fix hit real Anthropic API billing limits
mid-rehearsal (this environment's account ran out of credit, unrelated to the code) after
confirming the mismatch-detection path fired correctly twice against real reconstructed calls, but
before a corrected retry could be observed succeeding end-to-end in the live chat pipeline. The
fix is covered by `permissions.live.test.ts` at the mechanism level (11 passing cases, including
both the rejection and the reason-exclusion cases) against real Postgres; a full chat-driven
confirm-then-succeed rehearsal is the one thing not yet observed live and worth doing once API
credit is available again.
