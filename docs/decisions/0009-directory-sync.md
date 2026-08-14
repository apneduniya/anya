# 0009. People directory sync: Google Sheets, LLM-normalized, source-tagged grants

- **Status:** superseded 2026-08-13 by plan 0003, formalized as [ADR 0016](0016-pipedream-as-the-integration-broker.md) — see that plan's Phase 0c. The operator decided
  membership and role management should be chat-driven and DB-backed rather than synced from an
  external sheet ("completely handled by anya with no hard coded"); `src/directory/` was removed in
  full and `tools/roles/` (plan 0001 §6b) replaced it. **`phone.ts`'s E.164 normalisation survives**,
  moved to `lib/phone.ts` unchanged — the reasoning below for keeping it deterministic and away from
  an LLM applies exactly as much to a phone number typed in chat as to one read from a spreadsheet
  row, and `directory_profiles`/`role_grants` remain as operator-managed tables rather than a synced
  desired state. Kept below for the reconciliation reasoning, which is still the right *shape* for
  any future external-source sync, even though this specific pipeline no longer exists.
- **Date:** 2026-08-11

## Context

The organization already maintains a Google Sheet of people — phone number, name, domain, role,
social media handles, and free-text notes. The ask: use this as Anya's people-identity source so
she can know leads and core members properly (research them, connect them), while general members
(students) stay light-touch — they can still talk to her, they just don't need a rich profile.
Explicitly **not** the same thing as `memories` (agents/architecture/memory.md): the sheet is an
externally-maintained, structured roster; `memories` is provenance-tracked facts Anya learns from
conversation. Conflating them would break `memories`' own invariant that every fact traces to a
`source_message_id`.

Two constraints shape the design:

1. **Source-agnostic on purpose.** "Later if we have Notion instead of Google Sheets, we can use
   that" — the ingestion boundary must be a swappable adapter (agents/conventions/vendor-adapters.md's
   established pattern), not code that assumes spreadsheet cells.
2. **The sheet is messy, human-edited data**, not a clean API payload: free-text domain/role
   strings ("Web3 Lead", "web3-lead", "Lead – Web3"), inconsistent phone formats, social handles
   as bare usernames or full URLs or nothing. The user's own proposal — a script they run manually,
   using Claude (Sonnet) internally to normalize it — is the right shape for exactly this kind of
   fuzzy-matching problem, deliberately kept separate from Anya's live conversational loop.

Resolved with the user before implementation:

- **The sheet drives actual capability grants, not just profile data** — a domain+role column pair
  is treated as the organization's authoritative leadership record. Revoking access when someone is
  removed matters as much as granting it when someone is added.
- **A future chat-driven promote/demote command is deferred to `agent/` (phase 4)**, since it needs
  real intent recognition this codebase doesn't have yet. When built, it must ask for a single
  explicit confirmation before applying a change (recorded in
  `agents/architecture/permissions-and-intents.md`'s escalation section) and should call the *same*
  reconciliation function this sync script calls — only how the intent is recognised differs.
- **Live MCP-based tool access (Anya calling out to Sheets/Notion mid-conversation) is a distinct,
  later concern from batch sync**, addressed in `agents/integrations/mcp.md`, not this ADR.

## Decision

**A `DirectorySource` port** (`src/directory/types.ts`), read-only, one method:
`fetchRows(): Promise<readonly RawDirectoryRow[]>`. Google Sheets is the only adapter today,
reached via a **service account** (not OAuth, not an API key — the correct choice for an
unattended, headless script per Google's own guidance: OAuth needs a human in the loop and
long-lived refresh-token storage; an API key only works on genuinely public sheets, and this one
holds phone numbers). `google-spreadsheet` (0.7 MB unpacked) is used over the full `googleapis`
SDK (212 MB unpacked, bundles every Google API for the sake of needing one) — it gives header-name
row access for free, which matters because Google's own API returns rows as positional arrays
with **trailing empty cells omitted, not padded** (verified against the official reference), a
sharp edge a hand-rolled column-index mapper would need to defend against on every row.

**Claude (Sonnet, `config.model.main`) does the fuzzy matching only — never the parts that have a
correct deterministic answer.** Phone numbers are parsed by `libphonenumber-js` (a solved problem;
using an LLM for it would be slower, costlier, and strictly worse than a library with a real
answer). What the LLM is for: matching a free-text domain/role string onto the organization's
*actual* configured domains and role tiers. It is given that list explicitly and constrained to
choosing from it via `messages.parse()` + `zodOutputFormat` (Claude's structured-output API,
verified against the installed SDK) — **a domain or tier absent from the organization's own
config can never be silently invented**; an unmatched row is flagged for human review instead of
guessed.

**A new `directory_profiles` table** holds one row per synced person — bio, socials, the matched
domain/tier, and `rawSourceData` (the sheet row verbatim, for audit and re-processing without
re-fetching — the same archival convention `mentions.rawPayload` used at the time this was written;
that table was later removed, 2026-08-14, but the convention itself is unaffected). It also
proactively upserts a bare `contacts` row for anyone in the sheet who hasn't messaged Anya yet, so
a new lead is already known before their first message.

**`role_grants` gains a `source` column** (`"manual" | "directory_sync"`). The sync only ever
creates, updates, or revokes grants it tagged itself — a grant created by hand (or, later, via a
confirmed chat command) is never touched by a sheet re-sync, regardless of what the sheet says.
This is the concrete mechanism that lets "the sheet drives grants" coexist safely with "grants are
always a deliberate decision" (ADR 0008) — the decision was deliberate the moment someone chose to
run the sync and review its diff.

**The sync script defaults to dry-run and requires `--apply` to write anything** — same safety
posture as `ANYA_DRY_RUN` and `pnpm seed:org`'s idempotent-but-reviewable pattern. It prints a plain
diff (creates / updates / revokes / flagged-for-review counts) before anything is committed.

## Consequences

**Easier:** adding Notion later is a new adapter behind the same `DirectorySource` port — the
normalization, matching, and reconciliation logic is entirely source-agnostic already. Leads and
core members get rich profiles without hand-entry; removing someone from the sheet and re-running
the sync is how access gets revoked, not a separate admin action.

**Harder / accepted:**

- **Cost and latency**: every sync run costs one (batched, not per-row) Claude call. Batching the
  entire sheet into a single structured-output request keeps this to roughly what one long chat
  turn costs, not O(rows) calls.
- **The sheet becomes a trust boundary.** Anyone with edit access to it can now indirectly cause a
  `role_grants` change once the sync is next run. This is accepted because it mirrors reality — the
  sheet already *is* how the organization records who holds what role — but it means the sheet's
  own access control now matters to Anya's security model, not just to the roster's accuracy.
- **Phone number is the only reliable identity key.** Two rows with the same phone number are the
  same person; two people who happen to share a name are not. The sync must dedupe/match on phone,
  never on name, and must flag (not silently pick a winner) if the same phone number appears twice
  with conflicting data.

## Alternatives considered

**OAuth2 user-consent flow for Sheets access.** Rejected: needs a human to click through a consent
screen once and the script to persist/refresh a token indefinitely — the wrong shape for something
"I will run internally" on a schedule of the user's choosing, not a live end-user's own data.

**Full `googleapis` SDK.** Rejected on footprint (212 MB unpacked for every Google API to get one)
and on losing header-name row access, which `google-spreadsheet` provides directly.

**Routing the batch sync through an MCP server** (Google's own Sheets MCP server, or a community
one). Rejected for this use case specifically: Google's official Sheets MCP server is in developer
preview, is OAuth-based, and is designed to be used through an interactive MCP host (Claude's own
UI, or Google Antigravity) — not to be driven headlessly by a backend script. MCP is the right
mechanism for *live, conversational* tool access (see `agents/integrations/mcp.md`); a scheduled
batch ETL job with a multi-table reconciliation step at the end is not that shape of problem.

**Letting the LLM parse phone numbers too**, for a simpler single-pass prompt. Rejected: phone
parsing has a correct deterministic answer (`libphonenumber-js`) and no reason to accept LLM
variance on it — reserve the model for genuinely fuzzy matching only.

**Auto-applying sync results with no dry-run.** Rejected given the stakes (this can revoke
publishing/event-admin access) — matches the project's existing default-safe posture everywhere
else (`ANYA_DRY_RUN`, `ANYA_SHADOW_MODE` both default on).
