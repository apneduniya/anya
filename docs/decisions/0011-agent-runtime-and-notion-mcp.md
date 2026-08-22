# 0011. Agent runtime: stateless per-turn sessions, capability-scoped tools, a generalized write-confirmation gate

- **Status:** accepted; its Notion-specific MCP wiring (§ below) superseded by plan 0003, formalized
  as [ADR 0016](0016-pipedream-as-the-integration-broker.md) (2026-08-13) — Notion, like every other
  third-party app, now goes through a Pipedream connection
  (`tools/pipedream/`), not a dedicated `src/tools/notion/` server or `NOTION_TOKEN`. The
  three-layer capability model (§3) and the confirmation gate (§5) are unaffected and still the
  live design.
- **2026-08-19 addendum, §5's gate:** found and closed a real gap in the mechanism this section
  describes, not a rewrite of the design. §5's whole premise is that Claude Code's own
  `--permission-prompt-tool`/`canUseTool` round-trip is what lets `pending_confirmations` exist at
  all — but verified directly against the raw stream-json protocol that this round-trip **never
  happens** for a write-classified tool call (`Bash` and a real MCP tool alike, zero
  `control_request` frames, not merely answered wrong) whenever the Claude Code identity a session
  authenticates as has either of two real "auto mode" mechanisms configured
  (`permissions.defaultMode`, or a separate `autoMode.environment` block). `agent/rocky/index.ts`'s
  `resolveDefaultProvider` now refuses the `claude-cli` provider outright at boot when this is
  detected — see AGENTS.md's `src/agent/` bullet and `docs/plans/0005-primitives-scheduler-and-
  cloud.md` Phase 4 for the full investigation, live verification, and rejected alternative
  (overriding the setting from a lower-precedence source, which does not work).
- **2026-08-22 addendum, §5's gate:** a real usability gap, not a security gap — an operator
  report that the gate re-asked for an *identical, already-approved* action on every retry (a
  browser tab kept closing mid-task; the same `evaluate_js` script needed three separate yeses in
  fourteen minutes). §5's core property — one approval covers one exact, argument-matched call,
  never "any call to this tool" — is unchanged and was explicitly not what the operator asked to
  relax; a blanket bypass for a trusted-sender tier (`ANYA_CREATOR_JIDS`) was floated and rejected
  in favor of a narrower fix, applying to every sender. `agent/confirmation.ts`'s
  `loadRecentResolvedConfirmations` lets `agent/permissions.ts` auto-approve a repeat of an action
  the same contact already approved and had actually executed (`"consumed"`) in this exact chat,
  for this exact tool — a `"declined"` or `"expired"` match for the identical action stops the
  auto-approval and asks fresh instead, so a "no" is never silently overridden. See AGENTS.md's
  `src/agent/` bullet for the full mechanism and the `"mismatched"` state split it required.
- **2026-08-22 addendum, §5's gate — "follow OpenClaw on confirmation decisions" (plan 0008):**
  investigated adding OpenClaw's `auto` exec mode (an LLM auto-reviewer that can approve one
  low-risk action without asking) as a new tier ahead of asking a human. Found, and did not build:
  walked against every self-authored server's own gating rationale, the tier has no safe member —
  `Bash` and `evaluate_js` are this codebase's two tools that already, deliberately, decline to
  risk-classify a command/script, and they are also OpenClaw's *entire* `auto`-mode domain, so
  adopting it here would apply everywhere OpenClaw's own reviewer doesn't and nowhere it does; a
  real production query also found a genuine `write_file` decline-then-different-content-approval
  an auto-reviewer would plausibly have overridden. Built instead: `agent/write-allowlist.ts`,
  OpenClaw's *other* tier — deterministic pre-approval by an operator-authored rule, no model in the
  trust path — with exactly one rule (`write_file` under a configured path prefix) and an explicit,
  by-construction exclusion of `share`/roles/connections, confirmed directly with the operator as a
  security boundary rather than a detail: "that should be handled by human only." Also closed a real
  provenance gap in the existing repeat-approval mechanism (2026-08-22 addendum above): its own
  audit row was indistinguishable from a live human approval; `confirmationResolutionEnum` gained
  `"auto_allowed"` for both mechanisms so `resolved_as` alone still answers "on whose say-so."
  Confirmed, separately and explicitly, that repeat-approval itself keeps applying to `share`/roles/
  connections unchanged — the "human only" decision governs *novel* actions, not an already-shipped,
  already-requested mechanism for exact repeats of one a human already approved. Full evidence,
  rejected-tier writeup, and the live-test cross-contamination bug this surfaced and fixed in
  `share-confirmation.live.test.ts`: `docs/plans/0008-confirmation-decision-tiers.md`.
- **Date:** 2026-08-11

## Context

`agent/` (phase 4) is where a triggered WhatsApp message becomes a real model turn instead of the
temporary placeholder reply in `src/index.ts` ("Anya heard you — capabilities: ..."). Two things
had to be resolved before any of that could be built:

1. **What rocky-proxy actually requires**, verified against its real source (ADR 0010): sessions
   run on the `claude`/`claude-cli` providers only (Codex has no per-session tool-scoping field);
   `PermissionRequest` carries no requesting-human identity, so a handler must be closed over the
   resolved capability set at session construction, not look it up mid-call
   (`permissions-and-intents.md`, already recorded); headless auth needs only `ANTHROPIC_API_KEY`
   in the environment (verified against `claude-cli/src/auth.ts` — no interactive login required,
   already present in `.env.example`).
2. **The first live MCP integration is Notion, and the user explicitly chose the higher-risk
   configuration**: the existing `NOTION_TOKEN` (already write-capable, used today only by the
   not-yet-built ADR 0005 event-mirroring path) is reused rather than a new read-only integration,
   and write access (create/update tasks via chat) is in scope now, not deferred. This is a
   materially different risk profile from every write path built so far — Sheets sync is read-only
   (ADR 0009), social publishing has its own dedicated write-only credential set
   (`AGENTS.md` rule 3) — and `permissions-and-intents.md` had explicitly deferred exactly this
   kind of in-chat write action ("Escalation, deliberately absent") until a confirmed-approval
   mechanism existed. This ADR is that mechanism, built now because the user's choice requires it
   immediately rather than on the original promote/demote timeline.

Two more things were researched rather than assumed, because getting them wrong here means either
a system that can't run at all or one with a false sense of safety:

- **Notion's official MCP server** (`@notionhq/notion-mcp-server`, [makenotion/notion-mcp-server](https://github.com/makenotion/notion-mcp-server))
  runs as a stdio server with a single `NOTION_TOKEN` env var — no OAuth needed for an internal
  integration. This is a direct fit for rocky-proxy's `McpServerConfig` stdio shape
  (`{command, args, env}`) and for the already-existing `NOTION_TOKEN` config value.
- **The exact tool names it registers are not reliably known from documentation.** Two independent
  research passes on the same package returned different naming conventions (`retrieve-page-markdown`/
  `update-page-markdown`/`query-data-source`-style OpenAPI-operation names from one source,
  `notion-search`/`notion-create-pages`/`notion-update-page`-style friendly names from another) —
  likely because the self-hosted stdio package and Notion's hosted product surface expose different
  names, and the versioned tool set has changed across a recent major version. **Hardcoding either
  list as fact would be exactly the hallucination the user asked to avoid.** Tool names must be
  discovered empirically at setup time (§ below) and reviewed by a human before anything is classified
  as safe-to-auto-allow.

## Decision

### 1. Sessions are stateless: one fresh rocky-proxy session per agent turn

No `resume`/`forkSession`. Conversational continuity comes from context assembled fresh each turn
— relevant `memories` (recall path, `memory.md`) and the sender's `directory_profiles` row
injected into the prompt — not from keeping a live session (and its child `claude` process) open
per WhatsApp thread indefinitely.

**Why:** the group chat has many senders sharing one thread; a single resumable "session" doesn't
map onto per-sender turns cleanly, and a long-running Node process holding N live `claude` child
processes open (one per active conversation) is an unbounded-resource shape this codebase has
consistently avoided elsewhere (the WhatsApp socket itself is the one long-lived connection; the
DB uses `max: 1`; the Sheets sync is a one-shot script). `memory.md` already committed to
provenance-tracked recall as the continuity mechanism, not transcript replay — this is that
decision's natural consequence for `agent/`, not a new one.

### 2. Provider selection: `claude-cli` primary, `claude` (SDK) kept registered, Codex never

```ts
new RockyProxy([new ClaudeCliProvider(), new ClaudeProvider()]);
```

`claude-cli` is rocky's own production path (its `claude` SDK adapter is explicitly commented
"not routed in prod" in its own source). `claude` stays registered for parity/fallback, never
selected by default. Codex is excluded outright (ADR 0010) — this is restated here because it is
the mechanism this ADR's entire safety model depends on: `allowedTools`/`mcpServers` must actually
remove tools from the session, which only holds on these two providers.

### 3. Capability → tool mapping, three independent layers

`identity/access.ts`'s resolved `CapabilityKey` set becomes a session's tool surface at
construction time — the mechanism `permissions-and-intents.md` already named
(`capabilities → { allowedTools, disallowedTools, mcpServers }`), made concrete:

1. **Server omission.** Neither `ask_status` nor `notion_write` granted → the Notion MCP server is
   not included in `mcpServers` at all for that session. Not "disallowed" — absent. The tightest
   boundary available: nothing to connect to, let alone call.
2. **`allowedTools` restriction.** Server included (either capability granted) → `allowedTools`
   restricts to the classified tool-name subset that capability covers (read-only names if only
   `ask_status`; read+write names if `notion_write` too).
3. **`PermissionHandler` backstop.** Denies anything not in the resolved set even if it somehow
   appears, exactly as `permissions-and-intents.md` already specifies — and, new in this ADR,
   independently denies every write-classified tool call regardless of `allowedTools` unless a
   matching approved confirmation exists (§5). Layer 3 does not trust layer 2 — a write-classified
   tool being technically allowed is necessary but not sufficient to execute it.

### 4. Tool classification is verified empirically, then committed as reviewed data

`scripts/inspect-mcp-tools.ts` connects to the real, running Notion MCP server using the official
`@modelcontextprotocol/sdk` client (`Client` + `StdioClientTransport`, real published package,
current stable `1.29.0` at time of writing) and calls `tools/list` to print the actual registered
tool names, descriptions, and input schemas. A human runs this once against the real server,
reviews the output, and the resulting classification (`src/tools/notion/tool-classification.ts`)
is committed as an explicit, tested table mapping each real tool name to `"read"` or `"write"` —
not inferred from a naming pattern at runtime, and not guessed from documentation. **Any tool name
seen at call time that is not in this table is treated as `"write"`** (§5 applies to it) — fail-safe
by construction, so a Notion MCP server upgrade that adds a new tool never silently becomes
auto-allowed just because nobody has reviewed it yet.

### 5. A generalized write-confirmation gate — new `pending_confirmations` table

`permissions-and-intents.md`'s "Escalation, deliberately absent" section had already reasoned
through the shape this needed to take, for the promote/demote command specifically: *"a single
confirmation round-trip with the same person: Anya states the change back in full ... and only
applies it on an explicit yes."* This ADR builds that mechanism now, generalized to any
write-classified tool call, because the user's choice to enable Notion writes immediately requires
it — promote/demote can reuse the same mechanism when it is eventually built.

```
pending_confirmations
  id
  contact_jid            -- who is being asked to confirm
  tool_name               -- the exact classified tool name
  description             -- human-readable summary the model is instructed to have already stated
  input_snapshot           -- jsonb, the tool call's input, for audit and for the classifier
  created_at
  expires_at              -- created_at + 10 minutes
  resolved_at
  resolved_as             -- "approved" | "declined" | "expired" | null (still pending)
```

Flow:

1. Model attempts a write-classified tool call. `PermissionHandler` checks for an existing
   `approved`, unexpired, unconsumed row for `(contactJid, toolName)`. None exists → **deny**, with
   a message instructing the model to describe the exact action in plain language and ask the
   human to confirm before doing anything else this turn. A new `pending_confirmations` row is
   inserted (`resolved_as: null`). The model's natural-language response to the human *is* the
   confirmation prompt — no separate template, no out-of-band channel.
2. Human's next message is a fresh turn (§1). Before that turn's session is constructed, if an
   unexpired, unresolved `pending_confirmations` row exists for that sender, the cheap model
   (Haiku, `config.model.cheap` — same tier `memory.md`'s write-path classifier already uses)
   classifies the new message against the row's `description` as `approved` / `declined` /
   `unclear`. `unclear` is treated as `declined` for that attempt but leaves the row open until
   `expires_at` — the model can ask again rather than the whole action being lost to one ambiguous
   reply. Only `approved` marks the row resolved and lets the retried tool call through next time
   `PermissionHandler` checks it.
3. **One pending confirmation per contact at a time.** A new write attempt while one is already
   pending for that sender supersedes it (the old row is marked `resolved_as: "expired"` — not
   silently dropped, still auditable) rather than queuing multiple simultaneous pending actions a
   single "yes" could ambiguously resolve.
4. **10-minute expiry.** A `yes` said long after the fact should not confirm a forgotten action —
   same reasoning as an OTP window, not a novel judgment call.
5. **`config.safety.dryRun` suppresses execution, not just the confirmation prompt.** With dry run
   on, a write-classified tool call is logged as "would execute" and denied outright — it never
   reaches a `pending_confirmations` row or the real Notion API — the same posture ADR 0004/existing
   `dryRun` usage already applies to every other write path in this codebase (WhatsApp sends).

Keyed by `contactJid`, not by chat — two different senders in the same group each get independent
pending confirmations; one person's "yes" can never confirm another person's pending action.

### 6. The token's own scope is still the operational backstop it always was

Reusing `NOTION_TOKEN` doesn't remove the guidance already recorded in
`permissions-and-intents.md`: *"Grant the integration access to the chapter's task database only,
so a bug's blast radius is bounded to that database."* That's still true and still the operator's
job in Notion's own UI — this ADR's confirmation gate is the per-person authorization layer;
database-level sharing is the blast-radius bound if the gate is ever bypassed by a bug. Both apply;
neither substitutes for the other.

## Best-to-worst case, mirroring `directory-sync.md`'s format

1. **Clean read turn.** Sender holds `ask_status`. Session includes the Notion MCP server with
   read-classified tools allowed. Model calls a read tool, gets a result, replies. No confirmation
   involved.
2. **Clean write turn, confirmed on the first ask.** Sender holds `notion_write`. Model attempts a
   write tool, denied with the "ask first" message, replies in chat describing the action, human
   says "yes", next turn's classifier marks it approved, retried call succeeds.
3. **Write attempt, then declined.** Human replies "no" — classified `declined`, row resolved as
   such, model told the write in't happening, no further attempt this session.
4. **Write attempt, ambiguous reply.** Human replies something unrelated — classified `unclear`,
   treated as not-yet-confirmed, row stays open until expiry; model can ask again in plain language.
5. **Confirmation expires.** Human replies "yes" 15 minutes later — no matching unexpired row
   exists; treated as a fresh, unconfirmed write attempt (case 1 of the write flow), not a bypass.
6. **Sender has `ask_status` but not `notion_write`, tries anyway.** The write-classified tool
   names were never in that session's `allowedTools`, and the Notion server itself may have been
   included only for read tools — the model has no such tool to call in the first place. Not a
   refusal message; there is nothing to refuse.
7. **Sender has neither Notion capability.** The Notion MCP server is never included in
   `mcpServers` for that session at all (layer 1). No connection, no tool count, nothing to probe.
8. **Two different senders each have a write pending at once.** Independent `pending_confirmations`
   rows keyed by `contactJid`; each resolves only against that sender's own next reply.
9. **Notion MCP server fails to connect at session start** (network blip, bad token, Notion
   outage). Session still starts without it — `AgentSession`'s per-server `McpServerStatus` reports
   the failure; the composition root logs it and the turn proceeds on whatever tools did connect,
   with a context note so the model doesn't confusingly attempt something it doesn't have.
10. **A Notion API call fails mid-turn** (rate limit, archived page, invalid ID). Surfaced back to
    the model as a normal tool-error result, not swallowed — the model can retry, ask for
    clarification, or tell the human it failed, same as any other tool failure.
11. **The `claude` binary is missing or crashes on spawn.** `ClaudeCliTransport`'s `proc.on('error')`
    path fires; that one turn fails with a clear log naming the cause — this does not take down the
    WhatsApp connection or any other in-flight turn, since each turn is its own child process
    (§1's statelessness pays for itself here too).
12. **A tool call hangs.** Session-level timeout aborts the in-flight `can_use_tool`/tool-result
    wait and fails that turn cleanly rather than leaving a WhatsApp sender waiting indefinitely.
13. **`ANYA_DRY_RUN=true`.** Every write-classified attempt is logged as "would execute" and denied
    before touching `pending_confirmations` or Notion at all — safe to tune the whole flow against
    real conversations without ever mutating Notion.
14. **A Notion MCP server upgrade adds a new tool nobody has reviewed.** It is not in
    `tool-classification.ts` → treated as `"write"` by the fail-safe default (§4) → gated by the
    full confirmation flow even though nobody explicitly decided that yet. The failure mode of
    "forgot to reclassify after an upgrade" is "asks for confirmation it didn't strictly need,"
    never "silently allowed something new."

## What must exist in the schema before any of this works

- `pending_confirmations` (this ADR) — the single mechanism a write-classified tool call can ever
  pass through without an explicit human "yes" first.
- `src/tools/notion/tool-classification.ts` — reviewed, tested, fail-safe-unknown-as-write data,
  not inferred at runtime from tool-name patterns.

## Consequences

**Easier:** the confirmation mechanism this ADR builds is exactly what `permissions-and-intents.md`
already designed for promote/demote, generalized — that command, whenever built, is a new
write-classified "tool" (an in-process action, not literally an MCP tool, but gated the identical
way) reusing `pending_confirmations` rather than inventing its own approval flow.

**Harder:** every future write-capable integration (a second MCP server, a future Notion write
scope expansion) must have its tool names run through the same empirical-inspection-then-review
step before anything in it can be classified `"read"` — there is no shortcut that skips
`scripts/inspect-mcp-tools.ts` and a human review without falling back to the fail-safe (harmless,
but means an unreviewed new tool always asks for confirmation even for genuinely read-only
operations until someone reviews it).

**Committed to:** `claude`/`claude-cli` only, ever, for any capability-gated session (ADR 0010,
restated as load-bearing here). One `NOTION_TOKEN`, write-capable, shared between the (not yet
built) ADR 0005 mirroring path and this conversational path — if that ever needs separating, it is
a config and Notion-integration-settings change, not a rearchitecture, since both paths already
read the token from the same `config.notion.token`.

## Alternatives considered

**An out-of-band async approval queue** (message an organiser, wait on a matching reply, resolve a
pending call from a completely separate conversation). Rejected: adds a second identity
(approver != asker) and cross-conversation state matching that `permissions-and-intents.md`
explicitly reasoned against for the promote/demote case ("not a separate approver, a single
confirmation round-trip with the same person") — no reason surfaced here to depart from that for
Notion specifically.

**Hardcoding a tool-name allowlist from documentation.** Rejected outright: two independent
research passes on the same package returned inconsistent naming conventions. Committing either
list as fact risked exactly the hallucination this feature was built to avoid. Empirical
inspection + human review + fail-safe-unknown is the only version of this that doesn't rest on an
assumption.

**A separate read-only Notion integration token.** This was the recommended option; the user chose
to reuse the existing write-capable token instead, explicitly. Not revisited here — the
confirmation gate (§5) and the existing per-database sharing guidance (§6) are the controls that
choice's risk is carried by, not a second token.

**Resumed/long-lived sessions per conversation thread.** Rejected for the reasons in §1 — doesn't
map cleanly onto a shared group thread with many senders, and keeps a `claude` child process alive
per open thread indefinitely with no natural bound.
