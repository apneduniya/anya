# 0021. Consolidate `whatdoyouknow`/`who_is`/`search_chat_history` into `recall` + `roster`

- **Status:** accepted
- **Date:** 2026-08-21

## Context

The operator asked, directly: *"Can you tell me why Anya doesn't know how many members are in the
core group and cannot even access the chats? Why is this even happening? Why are you not giving her
the proper tools like how openclaw gives?... Anya is completely clueless."* Investigation found two
separate root causes: (1) the `@lid` participant-resolution fix (already merged) had never been
deployed to the host actually running the real WhatsApp connection, and (2) no tool existed at all
for a structured membership question ("how many members").

The first proposed fix — a narrow tool purpose-built for headcount questions — was explicitly
rejected by the operator: *"we need to go a bit broader... Anya should be able to use the whole data
overall... it is actually a very bad way to think that we need to create a headcount or a roster
tool, because it makes zero sense to even have that... check out how OpenClaw and herms do this."*
The ask was for Anya's tool surface to be as versatile as the data actually available to her —
memories, archive, attachments, workspace files — without hallucinating, and without a narrow
one-off tool per question shape.

Research into how comparable systems actually solve this (not guessed, verified via live web search
before writing any code): OpenClaw exposes one general `memory_search` plus one `sessions_search`,
never narrow per-question tools. Hermes Agent's memory providers stay in the single digits across
every backend checked; one provider (Holographic) is a *single* tool, `fact_store`, with
sub-operations as parameters rather than separate tools per operation. ElizaOS's entire retrieval
surface is three functions: `getMemories`/`searchMemories`/`getMemory`. Anthropic's own published
tool-design guidance (anthropic.com/engineering/writing-tools-for-agents) recommends exactly this
consolidation, with the concrete example of replacing `get_customer_by_id` + `list_transactions` +
`list_notes` with one `get_customer_context` tool.

The one thing none of those systems do — and the one thing this decision does **not** do either — is
give the model raw, unrestricted store access. A generic raw-SQL tool over Anya's own database was
considered and rejected in this same investigation: unlike a Pipedream connection, where the vendor
enforces access control on its own side, nothing else stands between a raw query and every
scope-protected row this codebase has (private DMs, private/organiser/internal-scope memories).

## Decision

**Two consolidated tools, not one, because the two question shapes are genuinely different.**

`recall(query?, about?)` replaces `whatdoyouknow`, `who_is`, and `search_chat_history` — fanning out
across memory recall (`recallRelevantMemories`/`getRecordForSubject`), the chat archive
(`searchArchive`, gated on `ask_chat_history`), and a new non-recursive keyword scan over the
ambient workspace's top-level files, all through already scope-checked functions. `about` resolves a
person via `identity/roles-repository.ts`'s `resolvePersonTargetByNameLoose` — added the same day,
after live testing against real chapter data showed the pre-existing exact-match resolver failing on
messy, auto-imported display names ("Krish Goenka BTech TIU"); tokenized prefix matching, the same
shape Slack's `@mention`/Discord's user search/"call John" all use, refusing to guess (and naming the
real candidates) when more than one person matches. Deliberately **not** used by `grant_role`/
`revoke_role`, which keep the strict exact-match resolver — a mis-targeted role grant is a real
security incident, a mis-targeted read just returns the wrong bio or nothing.

`roster(target, mode)` is new — no prior tool answered this question at all. Resolves `target`
against this chapter's configured groups first, then its role tiers (slug or name), refusing to
guess on no match or more than one. Kept as its own tool rather than a third `recall` mode: "how
many/who" is a categorically different question shape from `recall`'s ranked free-text search — a
deterministic count/list, `rows.length`, never asked of the model to judge. Universal, no capability
gate, matching `who_is`'s prior posture: a WhatsApp group's own member list is already visible to any
member through the native UI, and a role tier's holders are a leadership-structure fact.

Kept separate on purpose, not folded into either: `forget`/`share`/`who_can_see`/`undo_last_change`
(write/audit actions, a different question shape from retrieval) and `send_attachment` (an action a
search result leads to, not the search itself).

## Consequences

**Easier:** three narrow tools with drifting, overlapping documentation become two, each with one
clear job. A future "give her access to X" request has an existing consolidated shape to extend
(another fan-out branch in `recall`, or another target type in `roster`) rather than an invitation to
add tool number four.

**Harder, and accepted knowingly:**

- **`resolvePersonTargetByNameLoose` is a second resolver, not a replacement** — `roles-repository.ts`
  now carries both an exact and a loose matcher for the same table, with the split enforced only by
  which caller uses which. A future write-path caller reaching for the loose one by mistake would be
  a real, if unlikely, regression; nothing in the type system currently prevents it beyond the name
  and the doc comment.
- **Two live, honestly-reported gaps were found during end-to-end testing, neither caused by this
  work, both left open:**
  1. The `@lid` bug (already-merged fix, undeployed) blocks `recall`'s chat-history fan-out for every
     real group message, and — a broader consequence than previously scoped — silently drops an
     ordinary member's DM to Anya entirely (`agent/handle-message.ts`'s `isFromKnownMemberDm` keys off
     the same polluted `group_participants` data). Needs the deploy step, not new code.
  2. `roster`'s `mode: "list"` still shows a raw `@lid` string (or nothing resolvable) for a group
     whose participants haven't been correctly resolved — `mode: "count"` is unaffected, since
     counting rows needs no identity resolution, but list-mode name display inherits whatever data
     quality `group_participants` actually has.
- **No admin override on the loose resolver's ambiguity cap.** Listing up to 8 candidate names on an
  ambiguous match is a judgment call (avoiding a full-directory dump on a single generic token like
  "TIU"), not a value anyone asked for specifically — a chapter with genuinely >8 same-first-name
  members would see a truncated candidate list with no signal that it was truncated.

**Verified, not merely asserted:** `pnpm tsc --noEmit`, `pnpm lint`, `pnpm format:check` clean; full
non-live suite (753 tests) and every touched live suite (`memory`, `recall`, `roster`,
`share-confirmation` — 21 tests) passing against real Postgres, fixtures cleaned up afterward
(confirmed zero orphaned rows in production). End-to-end live-tested via `pnpm mock:whatsapp`
against real, synced chapter data (not a fixture): the exact original complaint ("how many members in
the group") now answers correctly; a full teach→recall→forget→recall round trip works, including the
write-confirmation gate; the operator's own example scenario (recovering a link from a saved
workspace note by asking a natural question) works end to end; a nonexistent group/role/person is
refused rather than hallucinated in every case tested.

## Alternatives considered

**A single tool covering both retrieval and structured membership questions** — rejected: "how many"
has one deterministic right answer that plain code can compute (`rows.length`), while `recall`'s
`query` mode is a ranked, possibly-empty set of plausibly-relevant hits. Folding both into one tool's
parameters would either force every membership question through irrelevant relevance-ranking
machinery, or force every free-text search through a resolver built for exact group/role names.

**Loosening `resolvePersonTargetByName` itself instead of adding a second resolver** — rejected:
that function is also `grant_role`/`revoke_role`'s target resolver, where strict matching is the
correct default. Loosening it globally would let a role grant land on the wrong person from a
generic partial name; the asymmetry between a mis-targeted read and a mis-targeted grant is real and
the two resolvers are meant to diverge.

**Giving the model raw SQL access instead of consolidating retrieval functions** — rejected, and
already rejected once before this decision in this codebase's own history: unlike Pipedream, nothing
external enforces access control on Anya's own database, so a raw query bypasses every scope check
this whole architecture exists to enforce.
