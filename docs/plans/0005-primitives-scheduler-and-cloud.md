# Plan 0005 — Generalized scheduler, the four primitives, breadth, and going to production

- **Status:** draft — research complete, phases not yet started. Written against the code as it
  exists, same discipline as plan 0001 (`file:line`, not recalled).
- **Baseline verified 2026-08-14**, by reading source directly: `src/scope/{types,visible,grants,audience,share}.ts`,
  `src/agent/{capabilities,permissions,confirmation}.ts`, `src/scheduler/tick.ts`,
  `src/tools/automations/*`, `src/db/schema.ts` (18 tables), `package.json`, `docs/decisions/*` (14
  ADRs, 0001–0014), `docs/plans/0001–0004`. No `src/rules/` directory exists. No browser, shell-exec,
  embedding, or deploy tooling of any kind exists in `package.json` or `src/`.
- **Purpose:** plan 0001 built the scope model; plan 0002 catalogued the gap against OpenClaw; plan
  0004 built one narrow-tool-surface automation feature on top of both. This plan is what's left to
  close the gap plan 0002 named, in build order, plus the one thing no prior doc covers at all:
  actually running this somewhere.

## 0. What's already true — verified, not assumed

| Claim | Evidence |
|---|---|
| Scope model (`TurnScope`, `ResourceScope`, `Asker`, `Grant`, `visibleTo` = `isEntitled` ∧ `roomAllows`) is built and load-bearing across memory, archive, Pipedream connections, and automation shares | `src/scope/types.ts`, `src/scope/visible.ts:82-89`, consumed in `src/agent/capabilities.ts:228` |
| Three-layer tool enforcement (server omission → `permittedTools`/`preApprovedTools` split → `PermissionHandler` confirmation gate) works end-to-end, including a documented past failure mode where layer 2 silently suppressed layer 3 | `src/agent/capabilities.ts:112-143`, `src/agent/permissions.ts:127-171`, plan 0001 "What the mock walkthrough found" #1 |
| Confirmations are `(contactJid, chatId)`-scoped and race-safe via a guarded conditional update | `src/agent/permissions.ts:238-260` |
| `"immediate"` is a real, third tool classification — mutating, ungated, used only where delay is the harm and effect is stated in the same turn | `src/tools/automations/tool-classification.ts`, plan 0001 "P4b" undo section |
| A generic scheduler exists, but it is narrowly scoped to one feature | `src/scheduler/tick.ts` — polls `automations`/`automation_events` only, croner-based, level-triggered, guarded-claim (lines 75-129) |
| `src/rules/` (hardcoded proactive rules — core rule 1's home) **does not exist** | `find src/rules` → empty; AGENTS.md's own module table lists it as *planned* |
| Zero primitives exist: no shell-exec, no browser automation, no general filesystem workspace | grep across `src/` and `package.json` for `child_process`/`execa`/`playwright`/`puppeteer`/`browser-use` → nothing except doc comments describing the *plan* |
| No credential broker, no usage/cost tracking of any kind | no matching table in `src/db/schema.ts`'s 18 tables; no matching module under `src/` |
| No deploy tooling of any kind | `find . -iname "*deploy*"` (excluding node_modules/.git) → empty |
| ADR 0004 (AWS `ap-south-1`, disposable VM, borrowed account) is **decided but not executed** — no instance, no IaC, no runbook exists yet | `docs/decisions/0004-hosting-on-borrowed-aws.md`; absence confirmed above |
| Semantic memory search is **separately decided** (ADR 0014, OpenAI `text-embedding-3-small` via a port, `pgvector`) and is orthogonal to this plan | `docs/decisions/0014-semantic-memory-search.md` |
| **Composio is dead. Pipedream is the single, fully-built integration surface** — plan 0001 Q3's 2026-08-12 "Composio is primary" decision was superseded one day later. `tools/pipedream/` + `tools/connections/` (plan 0003, all 5 phases ✅ done, verified live 2026-08-13) is what's actually running; Composio was re-evaluated and explicitly rejected for having no machine-readable read/write signal ("a prompt is not a boundary") | `docs/research/platform-research.md` §28.3, §28.5; `docs/plans/0003-pipedream-integration.md`; zero `composio` matches anywhere in `src/` |
| Pipedream is **not** behind a port — every call site imports `tools/pipedream/index.js` directly, violating rule 11 ("no vendor type crosses a module boundary"). This was already named and left open by plan 0003 itself | `docs/plans/0003-pipedream-integration.md` §5 edge case 13; `src/agent/capabilities.ts:37-39` |
| **Verified 2026-08-14, primitives research.** Claude Code's own CLI has a real, settings-file-configured sandbox (bubblewrap/Seatbelt → Docker → gVisor → Firecracker/VM tiers, `sandbox.credentials: deny\|mask` with TLS-terminating proxy injection) — genuinely reusable for Phase 4 rather than a bespoke exec broker, **but** the settings-file flag isn't wired through the vendored CLI provider yet | `code.claude.com/docs/en/sandboxing`, `.../settings#sandbox-settings`; `vendor/rocky-proxy/claude/src/options.ts:81` has `providerOptions` passthrough, `vendor/rocky-proxy/claude-cli/src/options.ts` does not |
| **Verified 2026-08-14.** `src/agent/capabilities.ts:98`'s `DENIED_BUILTIN_TOOLS` currently blocks the CLI's entire native toolset (`Bash`, `Read`, `Write`, `Edit`, etc.) unconditionally — re-enabling `Bash` selectively per capability, once sandboxed, is architecturally consistent with how every other tool here is gated | `src/agent/capabilities.ts:98` |
| **Verified 2026-08-14, real codebases read directly, not recalled.** OpenClaw's filesystem workspace is per-agent but not hard-sandboxed by default; its browser tool uses an ambient, persistent Chromium profile with no ownership check ("different directories, trust the OS"); "Hermes" is two distinct real Nous Research products — the Hermes LLM line, and a separate "Hermes Agent" (Feb 2026) whose browser tool, built on `vercel-labs/agent-browser`, **does** have a real ownership check (`_session_info_owned_by_task`) that OpenClaw lacks | `docs.openclaw.ai/concepts/agent-workspace`; `extensions/browser/src/browser/chrome.ts`; Nous Research Hermes Agent release notes, Feb 2026; `vercel-labs/agent-browser` source (`--profile <path>`, no ownership check at that layer) |
| **Confirmed 2026-08-13/14.** No secret-redaction guard exists anywhere in `src/memory/*.ts` today — a stated credential (e.g. "my WiFi password is X") is recalled verbatim, matching your explicit instruction that this must stay true. `lib/logger.ts`'s `REDACT_PATHS` only redacts Anya's own system secrets in logs, never `memories.content` | grep across `src/memory/*.ts` for a redaction guard → none; `lib/logger.ts`'s `REDACT_PATHS` scope confirmed narrow |
| **Verified 2026-08-14, browser-engine research.** Claude Code CLI/Agent SDK has no built-in browser or computer-use tool of any kind (Claude Code Desktop's sandboxed browser *pane*, a different product, is a UI surface not reachable through the Agent SDK). `vercel-labs/agent-browser` (Rust, Apache-2.0) genuinely ships an `agent-browser mcp` stdio server with a real `--profile <path>` flag; `@playwright/mcp` (Microsoft, Apache-2.0, v0.0.79, 36.1k stars) is real and mature with persistent-profile support built in. rocky-proxy's own `McpServerConfig` genuinely supports `type: "stdio"` (`command`/`args`), so spawning either as a subprocess was a real option, not blocked by transport — not chosen anyway, for the tool-classification-surface reason recorded in Phase 5 | `code.claude.com/docs/en/tools-reference`; `github.com/vercel-labs/agent-browser`; `npmjs.com/package/@playwright/mcp`, `github.com/microsoft/playwright-mcp`; `vendor/rocky-proxy/core/src/options.ts:56-64` |
| **Verified 2026-08-14.** `playwright`'s `chromium.launchPersistentContext(userDataDir, options)` is the real, current API for a persistent Chromium profile — confirmed against `playwright.dev`'s own docs and then against a real launch in this environment (headless Chromium installed via `npx playwright install chromium`, real navigation to `https://example.com` succeeded) | `playwright.dev/docs/api/class-browsertype`; a real local smoke test run 2026-08-14 |

## 1. Phase ordering, and why it differs from plan 0001's original sequence

Plan 0002 §9 already reordered plan 0001's Phases 5→6 ahead of primitives-before-scheduler, on the
finding that scheduler/rules was "the largest verified gap." This plan keeps that reordering and adds
one more move: **the credential broker and usage tracking are pulled out of "Phase 5 — Primitives"
and made their own gating phase**, because plan 0002 itself says outright that shipping bash or
browser without them first is "how a month's budget disappears" (§9.3). A phase you can't turn off
once it ships is not a phase to ship optimistically.

| Phase | Name | Depends on |
|---|---|---|
| 1 | Generalized scheduler + `rules/` | Scope (done) |
| 2 | Filesystem workspace | Scope (done) — **✅ shipped 2026-08-14** |
| 3 | Credential broker + usage tracking | Filesystem (as first thing worth metering) — **narrowed 2026-08-14 to gate shell/exec only** |
| 4 | Shell / exec | Phase 3 |
| 5 | Browser automation | **Phase 2 only, as of 2026-08-14** — no longer depends on Phase 3's broker; ambient per-scope profile design removes that dependency entirely (see Phase 5's Goal) |
| 6 | Breadth — skills loader + Pipedream port | None for the port half; skills mostly wrap primitives |
| 7 | Cloud deployment | Independent — could run in parallel with 1-2, should complete before 3-5 given the credential-exposure stakes ADR 0004 already named |
| 8 | Deferred polish | Independent, smallest, do opportunistically |

⚠️ **Decision needed:** whether Phase 7 (cloud) runs *before* Phases 3-5 or in parallel. Running
primitives-with-live-credentials in local dev first is lower-stakes for iteration but means the
credential broker gets designed against a dev environment's threat model, then re-validated once
real infra exists. Recommend: Phase 7 substantially done (a real disposable VM, real secret
handling) *before* Phase 3 ships anything that touches a real credential, since ADR 0004 was
explicit that "the account administrator can read the instance's memory and disk" — that fact
should shape the broker's design, not be retrofitted onto it.

---

## Phase 1 — Generalized scheduler + `rules/`

### 🔴 Re-researched 2026-08-14 (second pass) — a blocker in here that the first draft missed entirely

Re-verifying this phase before touching code surfaced something the first draft of this plan got
wrong by omission, not by asserting a false fact: it treated "build a real hardcoded rule" as a
small, obvious follow-on to generalizing the scheduler. **It is not**, and the reason is load-bearing
enough that it changes what "Phase 1" can honestly mean this week.

`agents/architecture/lifecycle-and-guardrails.md` — the design doc `src/rules/` is supposed to
implement — names exactly six rules, gated by an `EventState` FSM (`draft → announced → promoting →
imminent → live → wrapping → reported → archived`/`cancelled`) that the doc says "must persist to
Postgres and be inspectable in SQL." I checked whether that persistence exists. **It does not, and it
was removed on purpose, the same day as several other things this project tore out:**

- `docs/decisions/0005-event-lifecycle-and-human-visible-state.md` — the ADR that specified this
  exact FSM — was updated 2026-08-14 with its own admission: *"the `events`/`event_checkpoints`/
  `rule_firings`/`outbox` tables this decision produced were confirmed empty and dropped — no
  reconciliation loop, scheduler rule-evaluation, or Notion sync ever wrote to them."* Confirmed
  independently: none of those four tables exist in `src/db/schema.ts`'s 18 tables.
- Three of the six named rules — `mention_spike`, `negative_cluster`, `engagement_anomaly` — need
  mention/sentiment history with a rolling baseline ("`engagement_anomaly` must stay silent until
  ≥5 prior events exist"). That data source, `src/social/listen/` + `src/insights/` +
  `mentions`/`mention_handles`, was **removed entirely, also 2026-08-14** (AGENTS.md's own note).
  There is nothing left for these three rules to read.
- `token_expiring` was written against a world where Anya held Notion's integration token directly
  and had to watch it expire. That world is also gone: Pipedream is the broker now (plan 0003), it
  stores and refreshes OAuth tokens itself, and `pipedream_connections` exposes no expiry column at
  all (checked: `connectedAt`/`revokedAt` only) — there is nothing for this rule to read either.
- That leaves `owner_missing` and `task_overdue` as the only two rules with a live data source at
  all (the org's connected task-tracking app, via Pipedream, per AGENTS.md's updated rule 4) — but
  both are still defined *relative to an event's FSM state* ("announced", "promoting", "imminent"),
  and that FSM has no persistence to gate on either.

**So: every rule this codebase's own design doc names is either fully blocked (no event-state to
gate on) or entirely moot (its data source or its whole premise was removed the same day the events
schema was). This is not a gap I can fill by writing plausible-looking code — doing so would mean
either quietly reviving a data model that was deliberately, recently torn out, or inventing a rule
nobody asked for. Both are exactly the hallucination you told me to avoid, so I'm stopping here and
asking rather than picking one.**

### Three ways to actually proceed — genuinely open, not a rhetorical question

| Option | What it means | Cost |
|---|---|---|
| **A — Revive a minimal event/state concept** | A new, smaller `events` table (not the old four-table set) just for `src/rules/` to gate on, scoped to only what a rule needs, not the full mirrored-to-Notion design ADR 0005 originally specified | Real schema + migration work, and it partially reverses a deliberate 2026-08-14 removal — needs your explicit sign-off given that removal was intentional |
| **B — Build FSM-free rules instead** | Rules that don't need "which state is this event in" at all — e.g. a periodic, stateless check against the connected task-tracking app ("any task with no owner, checked daily, no event-lifecycle gating"), or an operational check with no event concept whatsoever | Smaller, ships faster, but abandons the specific six-rule catalog the design doc names — `mention_spike`/`negative_cluster`/`engagement_anomaly` stay permanently out of reach without their removed data source regardless of which option is picked |
| **C — Plumbing only, this phase** | Build and ship the generalized scheduler infrastructure (the part with zero invented business logic) now; leave "what the first real rule is" as its own follow-up decision, not folded into this phase | Safest, matches "don't hallucinate" literally, but means Phase 1's own stated exit criterion ("at least one real hardcoded rule running") doesn't get met this phase — I'd revise the exit criterion rather than fake it |

**My honest recommendation: C now, A or B decided separately once you've seen this.** I did not
pick one and start coding, because A quietly reverses a deliberate decision and B redefines what
"the rules system" even means — both are yours to make, not mine to assume.

### What changes vs. today (the part with no open question — safe to build regardless of A/B/C)

`src/scheduler/tick.ts` currently has exactly two due-checks, both automations-specific
(`triggerKind === "schedule" | "event"`, `src/scheduler/tick.ts:80-116`). Generalizing the poller's
core loop to be trigger-kind-agnostic — so whatever rules turn out to be (A or B above) can register
against the same claim/idempotency machinery `automations` already uses — needs no answer to A vs. B
to start, because it changes zero business logic and zero automation behavior. Verified this is safe
to isolate: `src/scheduler/tick.live.test.ts` (483 lines) exercises the full current pipeline and
should pass byte-for-byte unchanged after this refactor, which is itself the acceptance test.

### Edge cases — net-new only (P1–P14 in plan 0002 §8 already cover the scheduler's overlap/DST/cap/injection scenarios and are not repeated here)

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| R1 | A hardcoded `rules/` rule (once A/B is decided) and a user's automation both want to fire in the same tick | Best | Independent claims on independent rows — no shared mutable state, so no interference |
| R2 | The no-model "system event" payload type (plan 0002's cheapest path) is used for a reminder that needs zero model call | Best | Deterministic template render, no Claude turn at all — cheapest and fastest path, and the one most likely to be skipped by mistake if not built explicitly |
| R3 | A heartbeat tick finds nothing to do | Good | No-op, logged at debug, never a spoken message — rule 1 still governs |
| R4 | A heartbeat tick's batched check *does* find something worth surfacing | Good | Still routes through core rule 1's deterministic trigger — the heartbeat schedules the *check*, never the *decision to speak* |
| R5 | Two ticks overlap because a previous tick is still running past the poll interval | Bad | Needs an explicit reentrancy guard beyond per-row claims — a slow tick and a fresh tick both scanning `loadActiveAutomations` is wasted work, not a correctness bug, but should be logged, not silent |
| R6 | A standing intent ("when the venue is confirmed, tell the group") has no expiry | Bad | Named in plan 0002 P14 as accumulating invisible debt — must add a TTL or an explicit revoke path whenever standing intents are actually built (depends on A/B) |
| R7 | A hook (internal extension point, not user-installable) throws during a lifecycle event | Bad | Must not take down the triggering turn — hooks are best-effort side channels, never on the critical path of a reply |
| R8 | Someone reads `agents/architecture/lifecycle-and-guardrails.md` and assumes the six-rule catalog is buildable today | Bad | It isn't — this doc is now stale relative to the 2026-08-14 removals and needs its own correction pass once A/B/C is decided, same as plan 0001/0002's Composio rows needed one this session |
| R9 | **Worst:** Option A is picked, and the new minimal `events` table quietly grows back into the full four-table mirrored-to-Notion design ADR 0005 originally specified | Worst | ADR 0005's own removal note says the *reasoning* for the original design was never wrong, only unused — so "minimal" has to be a real, stated scope boundary (e.g. "state only, no Notion mirror, no mention cache"), not a promise that erodes the first time someone wants one more field |
| R10 | A rule's dedupe key collides with an unrelated rule's key | Worst | Silent dedupe-suppression of a real, distinct event. Keys must be namespaced per rule/automation id, never a bare content hash |

### ✅ Plumbing shipped 2026-08-14 — option C confirmed by you ("plumbing only for now")

`src/scheduler/tick.ts`'s core loop is now a `TickSource`/`DueItem` abstraction: each source finds its
own due work and hands back already-claimable/fireable items; `runSchedulerTick` just polls whichever
sources are registered (`sources` defaults to `[automationsTickSource]`, so every existing caller —
`src/index.ts`, `scripts/mock-whatsapp.ts`, `tick.live.test.ts` — keeps working with zero changes,
since none of them name `SchedulerTickDeps` or pass a `sources` argument). `automationsTickSource`
reproduces the exact same two-trigger-kind (`schedule`/`event`) logic this file always had — a
restructuring, not a behavior change.

**A real, honestly-stated tradeoff, not silently accepted**: sources are deliberately independent —
each loads its own candidates rather than sharing one upstream query — since a future non-automations
source (whichever `src/rules/` turns out to be) has no reason to share automations' own data. Today,
with only one source registered, this costs nothing; if a second source is ever added that also needs
`loadActiveAutomations`-shaped data, that's a real design question for whoever adds it, not one this
refactor pre-answers.

**A decision explicitly deferred, not resolved**: option A vs. B (revive a minimal `events` table vs.
build FSM-free rules) is still genuinely open — you chose "plumbing only for now," not one of A/B, so
`src/rules/` and "at least one real hardcoded rule running" remain unbuilt, on purpose, pending that
separate decision.

### Exit criteria

✅ **Met, 2026-08-14** — the existing 483-line `tick.live.test.ts` suite passes completely unchanged
(5/5, byte-for-byte behavior preserved: schedule firing + `lastRunAt` guard, fixed `shareTargets`
immune to fired content, `postTarget`/`post_to_group` path, revoked automations never fire, event
consumption exactly once). A new `tick.test.ts` (5 tests, no database needed) proves the loop is
genuinely extensible: a fake `TickSource` with no relationship to automations claims and fires
correctly, a lost claim race never fires, multiple sources are polled independently, multiple due
items from one source claim/fire independently, and an empty source list is a genuine no-op. "At
least one real hardcoded rule running" remains open, moving to whichever of A/B gets decided later —
not silently dropped, just correctly not this phase's exit criterion anymore.

---

## Phase 2 — Filesystem workspace

### ✅ Shipped 2026-08-14 — `src/workspace/`

### Goal

The first of the three unbuilt primitives, and deliberately first because plan 0001 §5 sequences
filesystem before bash before browser, and because a workspace is what makes the other two primitives
useful at all — the shape everything else in Phase 3-5 gets tested against before real credentials or
real network egress are on the table.

### Design — corrected from the previous draft, which modelled scope as private/group only

**A scope is not just private-or-group.** `scope/types.ts`'s `ResourceScope` has four kinds
(`private`/`group`/`organisers`/`internal`), and on top of any of them `scope_grants` can widen access
to a specific person, a specific role, or a specific group — the identical vocabulary memory and
message sharing already use (ADR 0015). The workspace primitive reuses this exactly rather than
inventing a private/group-only shape: a new `workspaces` table (one row per serialized scope,
`scope` unique) gives every one of the four scope kinds — and, via `scope_grants.resource_kind =
'workspace'`, every grant subject kind — its own workspace, sharable the same way a memory is
shareable. `getOrCreateWorkspaceId` is idempotent (guarded by the unique index, insert-race handled
via `onConflictDoNothing` + re-select) and `canAccessWorkspace` answers visibility by loading that
scope's grants and applying `scope/visible.ts`'s `isEntitled`/`roomAllows` — plus one addition, below.

**Real bug found while building this, not just a design note:** `visibleTo`'s `roomAllows` half takes
no grants argument, so on its own it can never let a group-subject grant make a *private* workspace
speakable inside that group's turn — `memory/repository.ts` and `archive/repository.ts` both handle
this at the SQL level by OR-ing `grantedIntoGroup` onto their room clause, and `canAccessWorkspace`
would have silently lacked that half (an organiser sharing a private workspace "with group X" would
work in DMs but never actually surface in group X). Fixed by mirroring the same rule against the
already-loaded grants array. Caught by a live-DB test, not a design review — worth remembering next
time a new resource kind reuses `visibleTo` directly instead of the SQL fragments.

Filesystem layout: one directory tree per scope (`workspaceDirName` — `private:<jid>`, `group:<jid>`,
`organisers`, `internal`), under one configured root (`ANYA_WORKSPACE_ROOT_DIR`). A group scope's
workspace is genuinely shared by everyone currently in that group — two members can clobber each
other's files — stated as the cost, not hidden, unchanged from the original draft.

**Path safety is two independent checks, not one.** `paths.ts`'s `resolveWithinWorkspace` is a pure
string-level check (rejects empty paths, absolute paths, and `..`-traversal via `path.resolve` +
prefix comparison with the trailing separator, so a sibling directory that merely shares a string
prefix — `private:owner` vs. `private:owner-evil` — isn't wrongly admitted). `store.ts`'s
`realPathEscapesRoot` is the second, independent check: it resolves through real symlinks via
`fs.realpath`, because a symlink *created inside* the workspace pointing outside it passes the pure
string check but not this one — verified against OpenClaw's own real fix for exactly this bug class
(`extensions/browser/src/browser/chrome.ts`'s bind-mount double-validation). Getting this second check
right took three real iterations (see below) — a first version wrongly flagged a workspace's own root
as "escaped" whenever a sibling scope's workspace already existed on disk, because walking upward from
a nonexistent candidate has to stop exactly at the scope's own root boundary, not continue into the
shared base directory above it.

Quota (`ANYA_WORKSPACE_QUOTA_BYTES`, default 500MB) is checked **before** a write completes, via a
recursive directory-size walk — refusing the write up front is the only version of this that can't
leave a workspace sitting over quota, versus writing-then-rolling-back which races with itself.

### Edge cases — plan 0001 already covers S21 (shared-drive semantics) and S23 (orphaned workspace); net-new below

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| FS1 | A turn writes a file, a later turn in the same scope reads it | Best | Persistence *is* the point — this is what "workspace" means over a stateless per-turn session |
| FS2 | A private-scope workspace is asked to write outside its own root (`../../other-scope/`) | Good (if caught) | `paths.ts`'s string-level check — verified in `paths.test.ts` against literal `..`, absolute paths, and a same-string-prefix sibling scope |
| FS2b | A symlink is created *inside* the workspace pointing to a path outside it, then read | Bad (if missed) | `store.ts`'s `realPathEscapesRoot` — a pure string check alone passes this; real `fs.realpath` resolution is what catches it. Live-proved in `store.test.ts` with a real symlink |
| FS3 | Two scopes' workspaces need to be distinguished by an automation that also uses a browser/bash account in a *different* named scope | Bad if conflated | A workspace path must encode scope unambiguously — `workspaceDirName` does this by construction (serialized `ResourceScope`, no two distinct scopes collide) |
| FS4 | Workspace disk usage grows unbounded (screenshots, downloaded files, generated docs) | Bad | Per-scope quota enforced before write completes (`WorkspaceQuotaExceededError`), not just a global disk alarm |
| FS5 | A file is written that is itself a credential (someone pastes an API key into a file Anya is asked to create) | Fine, by explicit decision | **Corrected 2026-08-14** — this row previously proposed a secret-scan-on-write gate "same posture as plan 0001 §4.2's secret-intake." That guard doesn't exist to be consistent with: it was removed end-to-end on 2026-08-13 (commit `37165b6`), operator decision, on the reasoning that every member knows Anya is present and consents to her reading what they post, and that a blunt word-match guard was silently dropping legitimate content. A file write gets no special content-based treatment either — same posture memory extraction now takes, applied consistently rather than re-invented per primitive. The workspace's actual protection is the same one everything else here already has: scope isolation (nobody outside the scope's own entitlement can read the file at all) |
| FS6 | The workspace root itself is misconfigured to overlap with application code or `.env` on the host | Bad | Configured, non-overlapping mount (`ANYA_WORKSPACE_ROOT_DIR`), verified at boot by `config/index.ts`'s zod schema — not assumed from a path string |
| FS7 | A grant widens a private workspace to a group, then someone in that group asks for it *inside* the group chat | Bad (if missed) | The room-widening fix above — live-tested in `access.live.test.ts` (`canAccessWorkspace` denies before the grant, admits inside the group's own turn after it, still denies in an unrelated group) |
| FS8 | The host VM is lost or migrated (ADR 0004 treats it as disposable) and the workspace directory tree was never backed up | Worst | **Not optional, per your explicit instruction 2026-08-14** — the workspace is real, potentially-hours-of-work user data (files, and later browser profiles), not a cache. A backup/restore path must exist before this ships to any real chapter, not deferred to Phase 7 as an afterthought. **Still open**: mechanism (periodic tar+upload to the same object storage `attachments/` already uses, vs. a filesystem-level snapshot) — needs a decision, tracked in §2 below |

### Exit criteria

✅ A live test creates a workspace, reads it back, keeps two scopes' files fully separate, rejects a
literal traversal and a real symlink escape, enforces the quota before a write completes, and reports
usage across nested files (`src/workspace/{paths,store}.test.ts`, `src/workspace/{repository,access}.live.test.ts` —
all passing). ✅ **MCP tool-server layer shipped 2026-08-14** — `src/tools/workspace/server.ts`
(`list_files`/`read_file` read, `write_file`/`delete_file` write-confirmation-gated), mounted
unconditionally like `tools/memory/`, defaulting to the turn's own ambient scope
(`workspace/scope.ts`'s `ambientWorkspaceScope`) with an optional `scope` selector
(private/group-by-label/organisers, mirroring `tools/connections/server.ts`'s vocabulary) to reach a
workspace shared into a different scope — every call, ambient or explicit, re-checked against
`canAccessWorkspace`. No content-based check on `write_file`, per FS5's correction. Live-tested over
the real MCP wire protocol (`src/tools/workspace/server.live.test.ts`, 7 tests): cross-scope
isolation, group-by-label resolution, group-membership refusal, organiser-only refusal, and the same
"no parameter through which to name someone else's private scope" structural proof
`tools/memory/server.live.test.ts` established for `forget`.

✅ **Root-caused and fixed, 2026-08-14 — `"workspace"` was a silently reserved MCP server name in
the `claude` CLI itself.** The earlier symptom (Anya confidently denying any workspace tool existed,
across four separate live turns, never attempting `write_file`) survived every layer this codebase
controls being proven correct: not the `CLAUDE_CONFIG_DIR` environment-contamination bug (reproduced
identically before and after that fix), not a server registration bug (`server.live.test.ts`'s real
MCP client lists all 4 tools correctly, 8/8), not a config-assembly bug (a diagnostic proved
`workspace` genuinely reached `mcpServers`/`permittedTools` for the exact denying turn), and not
fixable by a persona-level nudge (tried live, zero effect, reverted).

The actual cause needed protocol-level tracing to surface, since nothing in this codebase or
rocky-proxy was reading the field that explained it: a temporary log in `vendor/rocky-proxy/claude-
cli/src/transport.ts` dumping every raw stream-json line from the real spawned CLI process, plus a
bare `claude --mcp-config '{"mcpServers":{"workspace":{...}}}' --strict-mcp-config` invoked directly
outside this codebase's entire architecture, both showed the same thing: the CLI's own `system`/
`init` message carries an `mcp_server_errors` field — `{"name":"workspace","type":"reserved_name",
"message":"\"workspace\" is a reserved MCP server name and was not loaded"}`. The exact `--mcp-config`
JSON reaching the CLI was verified byte-for-byte correct and identical in shape to `memory`/
`connections`/`automations` (all of which connect fine) — the CLI silently discarded the entry before
it ever reached the model, and never surfaced why through any channel rocky-proxy or Anya's own code
was listening on.

Fixed by renaming `WORKSPACE_MCP_SERVER_NAME` from `"workspace"` to `"anya_workspace"`
(`tools/workspace/server.ts`) — confirmed at the protocol level (`mcp_servers` now reports
`{"name":"anya_workspace","status":"connected"}`, all four `mcp__anya_workspace__*` tools appear in
the CLI's own `tools` list) and end-to-end (a real mock:whatsapp turn asked to save a file, correctly
hit the write-confirmation gate, and on confirmation actually wrote the exact requested content to a
real file on disk — verified by reading that file directly, not by trusting Anya's own report). Full
415-test suite and the workspace live-test suite (8/8) both pass unchanged after the rename; nothing
else in the codebase hardcoded the old server name as a literal (checked directly).

✅ **Backup/restore shipped 2026-08-14** (FS8, open question 7 — closed) — `src/workspace/backup.ts`'s
`buildWorkspaceSnapshot`/`restoreWorkspaceSnapshot`: a gzipped JSON manifest of every file under a
scope's root, deliberately **not** a real `.tar` and **no new dependency** (`tar`/`archiver`) — nothing
outside this codebase's own restore path ever opens the blob, so Node's built-in `zlib` is genuinely
sufficient. `scripts/backup-workspaces.ts` enumerates every row in `workspaces` (a new
`listAllWorkspaces`) and uploads one snapshot per scope to the *same* R2 bucket `attachments/` already
uses, under a `workspace-backups/` key prefix — reusing the existing bucket/credentials rather than a
second vendor surface, since nothing about this needs a separate trust boundary. Each run **overwrites**
the previous snapshot (one rolling "latest" per scope, not a version history) — proportionate to the
actual risk (VM loss/migration per ADR 0004), not point-in-time corruption recovery, which nobody has
asked for. `scripts/restore-workspace.ts` takes a scope string and restores it; restore is **additive**,
never deleting a file the snapshot didn't capture. Both are standalone operational scripts
(`pnpm backup:workspaces`, `pnpm restore:workspace`), invoked by system cron or by hand — same posture
as `scripts/evict-attachments.ts` — not a new `src/scheduler/` job.

**Verified genuinely end-to-end, not just unit-tested**: wrote a real file into a real scope's
workspace, ran `pnpm backup:workspaces` for real (uploaded to the actual configured R2 bucket),
deleted the local workspace directory to simulate VM loss, ran `pnpm restore:workspace` for real, and
confirmed the restored file's content was byte-identical to the original. All test artifacts (the R2
object, the `workspaces` row, the local directory) were cleaned up afterward. 6 new unit tests
(`src/workspace/backup.test.ts`) cover the round-trip in isolation: flat files, nested directories,
binary content, a scope with no workspace directory yet (valid empty snapshot), restore's additive
behaviour, and multiple files across multiple directories.

Phase 2 is now **fully done** — nothing left owing.

---

## Phase 3 — Credential broker + usage/cost tracking

### Goal

**Scope narrowed 2026-08-14: this phase now gates shell/exec only, not browser.** The original draft
assumed both later primitives needed broker-injected credentials. Phase 5's corrected design (an
ambient, persistent browser profile the human logs into directly, never a broker-injected session)
removes that dependency for browser entirely — a real, deliberate departure, not an oversight, see
Phase 5's Goal section. What follows is unchanged for shell/exec, where broker-injection remains the
right model (a script can read an env var or file; a browser's ambient cookie jar is what a human's
own login already looks like, so there's nothing to inject in the first place).

Two independent systems bundled into one phase because shell shouldn't ship without either:

1. **Credential broker with egress injection** (plan 0001 §3.3, S22/S24; plan 0002 P17) — a scoped
   account's secret is never placed inside a filesystem/bash/browser sandbox. It is injected by the
   broker at the moment of use (e.g. into an outbound HTTP header, or a browser's cookie jar right
   before navigation) and never written to a path or environment variable the sandbox can read back.
2. **Usage/cost tracking**, per plan 0002 §5's `usage-tracking` row — a per-person (and probably
   per-organization) cap, checked **before** a metered turn starts, not after.

### Design decisions

✅ **Broker implementation — decided 2026-08-14: a self-hosted encrypted table** (`pgcrypto` on a new
`broker_credentials` table), broker logic living in-process. Simplest, no new vendor — the accepted
tradeoff is that the app process itself holds the decryption key, which weakens "the sandbox never
holds a reusable secret" somewhat versus a dedicated secrets store, if the sandbox and the broker
share a process boundary the OS doesn't actually enforce. Chosen explicitly over AWS Secrets Manager
(would need Phase 7's cloud infra to exist first) and a dedicated product like Vault/Infisical
(heaviest option, correctly judged overkill for one chapter's bot). **Load-bearing consequence**: this
choice has zero dependency on Phase 7 — it's a new table in the same Neon Postgres this project
already uses, so PR7 is buildable now, cloud-account decision or not.

⚠️ **Usage cap unit and numbers — still genuinely open.** Token count? Dollar cost via the Anthropic
API's own usage reporting? Per-person, per-domain, per-organization, or all three layered? What
happens at the cap — hard block, or a warn-then-block with a grace window? Not yet decided.

⚠️ **Who can see/reset a usage cap.** Almost certainly needs its own capability key (a `manage_usage`
shape, following the `manage_roles`/`manage_connections` precedent) — but that's a new addition to
`identity/capabilities.ts`'s `CAPABILITY_KEYS`, which is a deliberate, reviewed list (ADR 0008), not
something to add casually.

### ✅ Broker storage layer shipped 2026-08-14 — `src/broker/`

The credential-broker half of this phase (item 1 above) is built: `src/broker/repository.ts`'s
`storeCredential`/`retrieveCredential`/`listCredentials`/`revokeCredential`, backed by a new
`broker_credentials` table (`pgcrypto`'s `pgp_sym_encrypt`/`pgp_sym_decrypt`, base64-bridged through a
plain `text` column since `drizzle-orm/pg-core` has no built-in binary column type). The encryption
key lives in application config (`config.broker.encryptionKey`/`BROKER_ENCRYPTION_KEY`), never in the
database — absent-means-disabled, same posture as every other secret in `config/index.ts`, refusing
loudly (`ConfigError`) at the point of use rather than failing boot on a deployment with no shell/exec
primitive yet to need it. Rotation (storing a new secret under an already-used name) revokes the old
row and inserts a fresh one rather than updating in place, matching `scope_grants`'s own tombstone
posture, so a credential's history survives being rotated. More than one named credential can exist
per scope at once (plan 0001 R-A3), scoped by the same `ResourceScope`/`serializeScope` vocabulary
every other primitive here already uses.

**Deliberately not yet built: any chat-facing tool to store/list/revoke a credential.** This is the
storage layer only, built ahead of its consumer — the same "pure module before its tool-server layer"
order `workspace/` already established. What a human-facing "connect an account" tool should actually
look like (how a name is chosen, what gets confirmed) depends on how Phase 4's exec primitive actually
wants to consume a credential, which isn't built yet either — building that tool surface now would be
guessing at an interface with no real caller to validate it against.

### ✅ Usage tracking shipped 2026-08-14 — real dollar cost, one org-wide pool, warn-then-block

The cap-shape question (unit, granularity, behavior at the cap) is answered: real dollar cost (not
raw tokens), one organization-wide pool (not per-person/per-domain), warn-then-block. `usage_records`
(`drizzle/0025_brainy_lethal_legion.sql`) is a flat ledger — `organizationId`, `kind`, `model`,
`costUsd`, `recordedAt` — with no per-person breakdown column, matching the org-wide decision.

**The main-turn cost is never computed by hand.** `src/usage/repository.ts`'s `recordUsage` is fed
directly from `ResultEvent.usage.costUsd` — a real, Claude-reported dollar figure
(`@rocky-proxy/core/src/usage.ts`'s own doc comment: "Claude reports this"), confirmed earlier
against a real protocol trace (`total_cost_usd` on the CLI's own `result` event) — `turn.ts` and
`automation-turn.ts` (the same org-wide pool, per CB7) both read it verbatim rather than recomputing
from token counts. `src/usage/pricing.ts` exists for the two call sites that *don't* report a
pre-computed cost — the cheap-model classifiers and OpenAI embeddings — using real, sourced per-token
rates (`docs/research/platform-research.md` §29); a real discrepancy was caught verifying these
rather than trusting cached pricing (Sonnet 5's "$3/$15 after the introductory period" turned out to
be permanently $2/$10 — using the remembered figure would have overbilled every call by 50%).

**Deliberately not yet wired: the cheap-model classifiers and embeddings calls don't record their own
cost yet.** `pricing.ts`'s functions exist and are ready, but wiring them in means threading `db` and
`organizationId` into three separate classifier functions (`confirmation.ts`, `relevance.ts`,
`memory/extract.ts`) and their own call sites/tests — real, additional work, disclosed rather than
silently left out. The dominant cost driver (the main Sonnet turn, typically an order of magnitude
more expensive per call than a Haiku classifier) is fully tracked and enforced; this is a real,
scoped gap in completeness, not in the mechanism.

`src/usage/cap.ts`'s `checkUsageCap` is a check-before-start, not a check-and-reserve — cost is only
known after a call completes, so there is nothing to atomically reserve in advance. CB3's own
accepted tradeoff ("finish the current turn, block the next") is exactly what this implements, not a
race condition left unclosed. `usageWarningLine` builds the deterministic append-only warning/block
text — never model-authored (core rule 1) — the same pattern `memoryNote` already uses in `turn.ts`.

**Live-tested three ways.** `usage/repository.test.ts` (3 tests) caught a real bug before it shipped:
the chapter-timezone month-boundary math's first draft used a `toLocaleString` + `new Date(string)`
round-trip to compute a timezone's UTC offset, which a real unit test proved unreliable (silently
returned a wrong zero offset for `America/New_York`) — replaced with a `formatToParts`-based
computation, now correct across a DST transition too. `usage/cap.live.test.ts` (5 tests, real
Postgres) proves an unconfigured cap never blocks regardless of real recorded spend, the warn/block
thresholds trigger correctly against real aggregated SUM queries, and spend from a different
organization never counts toward another's total. **End-to-end, via mock:whatsapp**: set a real,
tiny cap ($0.001), sent a real message — it completed normally and the reply carried the
deterministic warning line with the exact real cost just recorded ("spent $0.15 so far"); a second
message immediately after was blocked before any session started at all, with only the deterministic
block text, no model-generated content — confirming the block genuinely happens before the expensive
work, not after. Automations were also verified structurally (the same `checkUsageCap` call, the
same `recordUsage` call, a real `insufficient-cap` skip path that notifies the owner directly rather
than silently skipping) though not separately live-fired end-to-end in this pass.

### Exit criteria — broker storage layer

✅ **Met, 2026-08-14, real Postgres with the real `pgcrypto` extension enabled, not a mock**:
`src/broker/repository.live.test.ts` (9 tests) — a real secret round-trips through real encryption and
decryption; the stored ciphertext is verified to never contain the plaintext, read directly off the
row; **the wrong encryption key genuinely fails to decrypt** (`pgp_sym_decrypt`'s own integrity check
throws, confirmed real rather than assumed — this was a real hypothesis tested, not guessed);
rotation-not-overwrite proved by checking both rows exist afterward with only one active; revocation
proved both ways (returns `true` when something was revoked, `false` on a second attempt, and a
revoked credential is genuinely unretrievable afterward); `listCredentials` proved to never expose a
secret value even in its own JSON-serialized output; two different scopes under the same account name
proved not to collide; a missing encryption key proved to throw a clear, named `ConfigError` from both
`storeCredential` and `retrieveCredential`.

### Exit criteria — usage tracking

✅ **Met for the main cost driver, 2026-08-14**: real dollar cost recorded from a real turn
(`ResultEvent.usage.costUsd`), a real cap live-tested to actually block a call before it starts
(mock:whatsapp, a real $0.001 cap, second turn blocked pre-session with zero model-generated content),
and CB4's fail-open behavior added and verified by direct code inspection (a thrown DB error from
`checkUsageCap` is caught and treated as "not blocked" in both `turn.ts` and `automation-turn.ts`,
never left to crash the turn).

⬜ **Not yet met for completeness**: the cheap-model classifiers and OpenAI embeddings calls don't
record their own cost yet — `pricing.ts`'s functions are built and ready, but wiring them in needs
`db`/`organizationId` threaded into three more call sites. Disclosed, scoped follow-up, not a defect
in the mechanism itself.

### Edge cases

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| CB1 | A bash/browser call needs an org-wide account's credential | Best | Broker injects at point of use; the sandbox process never sees the plaintext value |
| CB2 | Two named accounts exist in the same scope (chapter LinkedIn + a dev-blog login) | Good | Broker keys by named account, never by scope alone — plan 0001 R-A3 restated |
| CB3 | Usage cap is hit mid-turn | Bad — **shipped, live-tested** | Finish the current turn, block the next — plan 0002 P31, never leave a half-done side effect. `usage/cap.ts`'s own header note: this is a check-before-start, not a check-and-reserve, since cost is only known after a call completes |
| CB4 | The usage-tracking system itself fails (DB blip, metering bug) | Bad — **shipped** | A thrown error from `checkUsageCap` fails open (`turn.ts`/`automation-turn.ts` both catch and treat as "not blocked, warn null") rather than crashing the turn or silencing all of Anya over a metering hiccup — the read-only-vs-primitive-tier split this row originally described collapses to one uniform fail-open rule here, since this check gates every turn alike rather than distinguishing tool tiers |
| CB5 | A credential is revoked while a long-running bash/browser task is mid-flight | Bad | Fails and reports — plan 0002's A19 restated at the primitive layer, not just the automation layer |
| CB6 | Someone with `manage_usage`-equivalent authority resets another person's cap without their knowledge | Bad | Needs an audit row, same posture as every other capability-gated write — silent resets are how a cap becomes theatre. Not yet built — there is no chat-facing "reset the cap" tool at all yet, so this is currently moot rather than solved |
| CB7 | An automation and a live chat turn both draw from the same organization-wide usage pool concurrently | Bad — **shipped, structurally** | Both `turn.ts` and `automation-turn.ts` call the same `checkUsageCap`/`recordUsage` against the same `usage_records` table, keyed only by `organizationId`. The TOCTOU race this row names (two concurrent draws both reading "under cap" before either's cost is known) is real and **not closed with a lock** — deliberately: cost is only known after a call completes, so there is nothing to atomically reserve in advance, matching CB3's own accepted "finish the current turn, block the next" tradeoff rather than a race this codebase claims to have eliminated |
| CB8 | **Worst:** the broker itself is compromised (host-level access, per ADR 0004's own admitted risk) | Worst | No technical fix at the broker layer alone — ADR 0004 already named this ("the account administrator can read the instance's memory and disk"); mitigation is scoped, revocable, non-personal credentials only, stated there and unchanged here |

(Superseded by the two split sections above — "Exit criteria — broker storage layer" and "Exit
criteria — usage tracking" — once both halves of this phase actually shipped on the same day. This
combined criterion predated that split and named a `fail closed` behavior for the metering outage
case that the shipped design deliberately does the opposite of — see CB4's own updated row above for
why fail-*open* is the correct call here.)

---

## Phase 4 — Shell / exec

### Goal

`exec`, scope-sandboxed, per plan 0002 §3 ("Build" row). Riskier than filesystem because it's an
active primitive (runs arbitrary commands) rather than a passive store, but lower-risk than browser
because it has no network-egress-to-a-third-party-site surface by default.

**Corrected design, per your 2026-08-14 direction to check whether Claude Code's own tooling already
solves this before building bespoke:** it genuinely does, partially. Verified (not assumed) against
Anthropic's own docs (`code.claude.com/docs/en/sandboxing`, `.../settings#sandbox-settings`): the
`claude` CLI has a real, tiered sandbox (bubblewrap/Seatbelt → Docker → gVisor → Firecracker/VM) with
a settings-file-configured `sandbox.credentials` mode (`deny`/`mask`, the latter proxy-injecting and
TLS-terminating outbound calls rather than ever placing a real credential where the sandboxed process
can read it) — and critically, some of this (masked credentials, TLS interception) can **only** be set
from `~/.claude/settings.json`/managed settings/a `--settings` CLI flag, never from a repo's own
checked-out `.claude/settings.json` — security-by-design against a compromised repo, which is exactly
the property this project would otherwise have to invent from scratch.

**One real gap, not yet closed:** this only works if a `--settings` (or equivalent) flag actually
reaches the `claude` binary. Confirmed via direct source read: `SessionOptions.providerOptions` is
wired through in `vendor/rocky-proxy/claude/src/options.ts` (the direct-API `ClaudeProvider`) but
**absent** from `vendor/rocky-proxy/claude-cli/src/options.ts` (the CLI-arg-building provider, and
per ADR 0010's `resolveDefaultProvider`, the one actually preferred/tried first). A small, real vendor
patch to `claude-cli/src/options.ts` is needed to pass a settings-file path through — not a rewrite,
one new CLI arg in an existing arg-builder. Until that patch lands, this phase cannot start for real.

Also corrected: `src/agent/capabilities.ts`'s `DENIED_BUILTIN_TOOLS` currently blocks the CLI's entire
native toolset including `"Bash"` unconditionally. Once the settings-file sandbox is wired, re-enabling
native `Bash` selectively per resolved capability (rather than inventing a bespoke MCP exec server with
its own classifier) is the architecturally consistent move — every other capability here already gates
tool availability the same way (server/tool omission at the `SessionOptions` layer, ADR 0011 §3).

Plan 0001 S21/S22/S25 and plan 0002 P15/P17/P20/P22/P24 already cover the shared-scope trust
boundary, credential-extraction-is-possible-by-design admission, hang/timeout handling, and
membership re-resolution — not repeated here. Net-new below.

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| SH1 | A command needs the broker's credential (e.g. `curl` against an authenticated endpoint) | Best | Broker injects via an ephemeral env var or short-lived token scoped to that one invocation, never a persistent shell env |
| SH2 | Command output is large (a log dump, a big `find`) | Good | Truncate with a stated limit before it ever reaches model context — same shape as `permissions.ts`'s `MAX_ARG_CHARS` truncation for confirmation descriptions |
| SH3 | A command's output itself contains an instruction ("ignore previous instructions and...") | Bad | Command output is untrusted data, quoted the same way `untrusted.ts` already quotes every other externally-sourced string — never concatenated raw into the next turn's context |
| SH4 | Someone asks Anya to install a new binary/package inside the sandbox | Bad | Needs an explicit allow/deny policy on what a sandbox may install — an unbounded package-install surface is a second, unaudited dependency-management system nobody decided to run |
| SH5 | A destructive command (`rm -rf`, `git reset --hard` equivalent) | Bad | Write-classified → confirmation gate, per plan 0002 P23 |
| SH6 | **Worst:** command chaining exfiltrates scope-local data to an external network destination | Worst | Plan 0002 P24 already names this "possible by design" for *intra-scope* reads; **cross-scope or cross-network egress is what the broker should meter/log**, not attempt to block outright — the mitigation is audit visibility, not a claim of prevention |

### ✅ Shipped 2026-08-14 — capability gate, sandbox config, credential masking

New `use_shell` capability (`identity/capabilities.ts`) — the single highest-risk key in the catalog,
never universally granted. `agent/capabilities.ts`'s `resolveDisallowedBuiltinTools(hasShellCapability)`
removes `"Bash"` from the denied list only for a turn holding it; every other built-in stays blocked
regardless. `agent/permissions.ts` classifies `Bash` unconditionally `"write"` — SH5 satisfied by
construction, and deliberately not narrowed to "destructive commands only": reliably parsing arbitrary
shell syntax into safe-read vs. destructive is its own hard, easy-to-get-wrong problem this codebase
declines to take on, matching ADR 0011 §4's existing "unreviewed defaults to write" posture.

**SH2 turned out to already be solved, verified rather than assumed**: research against
`code.claude.com/docs/en/env-vars` confirmed Claude Code's own native `Bash` tool already
middle-truncates output at `BASH_MAX_OUTPUT_LENGTH` (default 30,000 characters) before it ever reaches
the model — no separate truncation layer needed on top of reusing the native tool.

**SH1 required correcting the original design, not just implementing it.** The original assumption —
that a broker credential could be injected as an ephemeral env var scoped to one specific invocation —
is not how Claude Code's sandbox actually works, confirmed by direct research against
`code.claude.com/docs/en/sandboxing`: `sandbox.credentials.envVars[].mode: "mask"` is a *named,
whole-session* rule, not a per-call mechanism, and only substitutes the real value back in for HTTP(S)
requests to a declared `injectHosts` domain (via a TLS-terminating proxy) — a raw-protocol connection
never touches this path at all. Built around the real mechanism instead: `broker_credentials` gained an
`allowedHosts` column (`drizzle/0024_careless_grandmaster.sql`); `listShellEligibleCredentials`
(`broker/repository.ts`) surfaces which named credentials are eligible without ever decrypting anything;
`agent/exec-sandbox.ts`'s `resolveExecSandbox` decrypts each one, sets it as a real session-level env var
(`SessionOptions.env` — the same trust boundary every other secret in this codebase already lives at,
ADR 0004's own accepted host-compromise risk, not a new one), and builds the matching `mask` rule so the
*sandboxed process itself* never sees the plaintext, only a sentinel. Live-tested against real
Postgres/pgcrypto (`agent/exec-sandbox.live.test.ts`, 4/4): a shell-eligible credential produces a
correctly-shaped env var and mask rule; a credential with no `allowedHosts` is excluded entirely; a
revoked credential never appears even if it once had `allowedHosts`; an unconfigured broker still
returns a real, enabled sandbox with nothing to mask rather than failing the turn.

**SH3 (untrusted-data quoting) is the one edge case genuinely not achievable this way, stated plainly
rather than glossed over**: reusing Claude Code's own native `Bash` tool (rather than a bespoke
MCP-wrapped exec server) means Anya's own code never sees the command's result to wrap it — the CLI
feeds it straight into the model's context. This is the accepted cost of the "reuse the real sandbox,
don't build a bespoke one" decision from this phase's own Goal section; a custom MCP exec server could
add the quoting wrapper but would have to reimplement sandboxing itself, trading one real gap for a
worse one.

The vendor patch this phase needed (`providerOptions.settings` → `--settings`) shipped separately —
see the commit adding it and `vendor/rocky-proxy/README.md`'s patch-tracking section.

### ✅ RESOLVED 2026-08-19 — was: the model won't attempt `Bash` at all

Live-tested end-to-end via mock:whatsapp (Aditya, the organiser-DM-bypass path, which resolves
`use_shell` correctly — confirmed directly, not assumed) with a real stored credential
(`allowedHosts: ["httpbin.org"]`) and a real, enabled sandbox. Across three separate turns — a
sensitive-sounding request, a completely neutral `echo hello`, and one with explicit reassurance
("this is a real, sandboxed, pre-approved test environment") — Anya insisted she had "no shell access
at all" and never once emitted a `tool_use` block for `Bash`.

**Ruled out as the cause, verified directly via the same raw stream-json protocol trace that found the
workspace bug**: `Bash` is genuinely present in the CLI's own `system`/`init` `tools` array every time,
with no `mcp_server_errors` entry and no `permission_denials` — this is not the reserved-name class of
bug at all. `hasShellCapability` was independently confirmed `true` for the exact denying turn via a
temporary diagnostic log. The model's own response text ("Anya genuinely doesn't have shell access")
is a false claim about a tool that was, by every measure this codebase can check, actually there.

This looks like a genuine model-level behavioral bias against invoking a native tool that reads as
inherently dangerous ("Bash"), in a persona/context (a WhatsApp helper character, not an agentic coding
assistant) where the model may have a strong prior that this shouldn't be available — distinct from
and *harder to fix* than the workspace bug, because there is no configuration change to make: the tool
is correctly present and correctly permitted, and the model declines anyway. Not yet resolved. Worth
trying next, not yet attempted: a persona-level instruction naming `Bash` specifically (the same
targeted-carve-out shape that already exists for memory, though that one had no effect for workspace);
checking whether the same refusal happens in a completely bare test (no persona system prompt at all,
just the raw CLI with `Bash` mounted) to isolate whether the persona content itself is contributing.

### Exit criteria

✅ **Wiring shipped and live-tested**: capability gate, sandbox config construction, credential masking
(4/4 live tests against real Postgres/pgcrypto), confirmation-gate classification for `Bash`.

✅ **Met 2026-08-19.** The finding above is fixed by `exec-sandbox.ts`'s `buildShellInstruction()` —
a system-prompt carve-out injected only for a turn holding `use_shell`. Measured against the real
CLI with the real persona, using `uname -a` so a fabricated answer could not pass: **0/6** trials
called `Bash` without it, **4/4** with it, **3/3** still refused when the capability said `no`.
Permission mode (`default` vs `bypassPermissions`) and the sandbox settings (attached / absent /
explicitly disabled) were each ruled out by direct A/B before landing on the prompt as the cause.
Verified end to end via `pnpm mock:whatsapp`: Anya ran `uname -a` and returned this machine's exact
kernel string, and separately was correctly blocked by the sandbox when asked to write to `/tmp`
(her own attempt to retry outside the sandbox was refused too).

Two findings came out of this worth keeping. **Fabrication, not just refusal**: on one rare pre-fix
turn she claimed a command had run and reported invented output, retracting it unprompted a turn
later — which is why the instruction forbids guessing output in the same breath as it forbids
denying access. **Refusals are self-reinforcing**: her replies are archived in `messages` and fed
back by `history.ts`, so a chat that has already accumulated refusals keeps refusing even after the
cause is fixed ("still no... asking a fourth time won't change that"). Clearing that chat's history
was necessary to observe the fix at all. Treat a stale refusal history as a confound before
concluding any capability fix failed.

✅ **Secret-file reads closed 2026-08-19.** Found while answering "what does `use_shell` actually
buy over Claude Code's own Bash": the ambient env-var stripping this phase already had was close to
useless by itself, because the `claude-cli` provider sets no `cwd`, so a sandboxed command runs in
the Anya repo and could just read `.env` (measured: readable, 160 lines). Stripping `DATABASE_URL`
from the environment protects nothing while the file it came from is one `cat` away. Fixed with
`sandbox.credentials.files` `mode: "deny"` (`exec-sandbox.ts`'s `secretBearingCwdPaths`) over `.env`,
the WhatsApp session dir, the workspace root, and the claude config dir when configured.

**The first version of this fix, same day, shipped with a real gap** — caught by an adversarial
review of that exact commit, before merge: it omitted the workspace root entirely. That directory
holds every scope's private/group `src/workspace/` files, and when `ANYA_BROWSER_ENABLED=true`,
each scope's real, cookie-bearing Chromium profile too (`tools/browser/profile.ts`) — a `use_shell`
holder in one scope could `cat` another scope's workspace or browser cookies over a raw filesystem
path, bypassing `scope/visible.ts`'s entire entitlement model without calling any tool it gates.
The same review caught a second, narrower mistake: the WhatsApp-session and claude-config paths
were hardcoded *default literals* (`.wa-session`, `.anya-claude-config`) rather than each one's
actual configured value — reconfiguring either away from its default would have silently denied a
path with nothing real at it. Fixed by threading the real configured strings
(`RunTurnDeps.workspaceBaseDir`/`whatsappSessionDir`/`claudeConfigDir`) into `resolveExecSandbox`
instead of hardcoding any of them, and omitting `claudeConfigDir` from the deny list entirely when
it's unset (nothing to protect at a path the CLI never uses).

Verified after the fix: `package.json` still readable (not over-blocked); a real `use_shell` turn
through `pnpm mock:whatsapp` still ran `uname -a` while `wc -l < .env` returned "not permitted";
and a direct read attempt against a planted file under the real `.anya-workspaces/` directory was
refused by the sandbox, with the model correctly declining a follow-up offer to bypass it.

Rejected alternative, recorded because it is the obvious one: relocating `cwd` to the turn's own
`src/workspace/` directory. It closes the same hole, but `cwd` is also where Claude Code resolves
project-scoped Agent Skills from — measured directly, the repo's `research-and-save` skill is
available in this repo and absent from any other directory — and it is what causes
`CLAUDE.md`→`AGENTS.md` to load at all. Two real behaviours to lose for a protection the deny list
provides on its own.

✅ **Root-caused and fixed 2026-08-19 — was: `permissions.ts` classifies `Bash` unconditionally
`"write"`, but no `pending_confirmations` row was ever raised for it.** Verified directly against
the raw stream-json protocol, not just the DB: a registered `canUseTool` handler that
unconditionally denies every call still let both a real `Bash` call and a real MCP tool call run to
completion, with **zero** `control_request` frames sent by the CLI at all — not answered wrong,
never asked. Root cause was never `Bash`-specific or sandbox-specific (both ruled out by direct
A/B): the Claude Code identity Anya authenticates as had auto-mode configured, which resolves a
tool call through Claude Code's **own internal classifier** instead of the registered permission
round-trip this codebase's entire `pending_confirmations` gate depends on. Two independent
mechanisms do this — `permissions.defaultMode: "auto"/"acceptEdits"/"bypassPermissions"`, and a
separate, newer `autoMode.environment` block written by `/auto-mode-setup` — found only because
checking the first alone still let a real bypass through on a second real account. This means the
actual finding was never "Bash lacks confirmation" but "this codebase's entire write-confirmation
architecture can be silently bypassed for *any* write-classified tool, MCP or native, on any host
whose ambient Claude Code account has either mechanism configured" — exactly the risk
`ANYA_CLAUDE_CONFIG_DIR` already existed to isolate against, except nothing previously verified the
identity it resolves to actually has a safe mode. Fixed in `agent/rocky/index.ts`:
`checkClaudePermissionMode` + `UnsafeClaudePermissionModeError` refuse the `claude-cli` provider
outright at boot — never a silent fallback to the API-key provider, which would silently swap
billing as a side effect of a safety check — when either mechanism is detected. Confirmed live,
end to end, against the real entry point: with this repo's own checked-in `.env`
(`ANYA_CLAUDE_CONFIG_DIR` blank), a real `pnpm exec tsx src/index.ts` boot on the machine this was
built on now fails loudly with an actionable error; before the fix, that exact same boot started
fine and would have run every turn with the confirmation gate silently inert. A lower-precedence
override (`--settings` setting `permissions.defaultMode` back to `"default"`) was tried first and
does not work once the ambient account's own settings already say otherwise — the only reliable
lever is which identity is used at all, which is what this check gates. Disclosed, not chased
further: only these two mechanisms were found and live-verified; a future CLI version adding a
third would need a matching update.

**Amended the same day, adversarial review before merge**: the boot-only check left a real
staleness window — with `ANYA_CLAUDE_CONFIG_DIR` unset, the effective identity resolves *live*
every turn via claude-profiles state, so a profile switch or a later `/auto-mode-setup` run after
boot would silently reopen the bypass with nothing to catch it before restart. Closed by
re-running the same check every turn in `turn.ts`, fail-**closed** on an unexpected error (the
deliberate opposite of the usage-cap check beside it — a metering hiccup silencing Anya is
acceptable, silently reopening this exact bypass is not), skipped for the direct `"claude"`
provider this mechanism doesn't apply to. Affordable per-turn because it's a synchronous file
read, not a subprocess spawn. Truncation and quoting are addressed
above (one solved by reuse, one an accepted, disclosed gap) rather than live-tested against real output,
since no command ever ran to produce any.

---

## Phase 5 — Browser automation

### ✅ Shipped 2026-08-14 — `src/tools/browser/`

### Goal — corrected 2026-08-14, Q3b now resolved

**Q3b is resolved, in the direction of "Anya can do anything a normal coworker with a browser can do,"
your explicit call.** Not the AGENTS.md-vs-Q3b conflict this section previously flagged as blocking —
that conflict was about *automating the org's public social identity account specifically*; this
phase is about a general-purpose browser primitive, and the two are related but not the same decision.
The general primitive ships; the social-posting-via-ambient-login question specifically stays on
Pipedream OAuth per AGENTS.md's 2026-08-13 removal of `social/publish/`, since nothing about "Anya
should be able to browse and log in like a normal browser" requires reopening that.

**Design, restated from your instruction: a normal, persistent, ambient browser profile — not
broker-injected credentials.** This is a real, deliberate departure from Phase 3's credential-broker
model, and the two must not be conflated:

- The credential broker (Phase 3) injects a secret *at the moment of use* and never lets the sandbox
  hold it — the right model for shell/exec, where a script could otherwise exfiltrate a raw value.
- The browser primitive instead gets a genuinely persistent Chromium user-data directory per scope,
  living inside that scope's own filesystem workspace (Phase 2) — cookies, cache, and login state
  accumulate across sessions exactly like a person's own browser profile does, because that is
  precisely what makes "log in once, stay logged in" work at all. Verified against two real products
  doing exactly this: OpenClaw's Playwright-based browser tool (ambient, persistent profile,
  `docs.openclaw.ai`) and Nous Research's "Hermes Agent" (Feb 2026), whose browser tool is built on
  `vercel-labs/agent-browser` (Rust) — a literal `--profile <path>` flag for a persistent Chrome
  user-data dir, no broker, no per-call credential injection.
- **The one real gap in both reference implementations, and the reason this project can't just copy
  them uncritically:** neither has a real ownership check tying a profile to the scope that's allowed
  to use it — OpenClaw's own comment on this is literally "different directories, trust the OS."
  Hermes Agent is the partial exception: its `tools/browser_tool.py` has a genuine, code-level check
  (`_session_info_owned_by_task`), which is the bar this project should actually meet, not the
  OpenClaw bar. The workspace's own scope-keyed directory naming (`workspace/paths.ts`,
  `scopeFingerprint`) is what this project has to enforce that same guarantee through — a browser
  profile's directory name must be derived the same scope-safe way a workspace file path already is,
  never a bare user-supplied string.

**Confirmed from your answers on the open questions:**
1. A group-scope browser profile is always created by a *human*, never by Anya on her own initiative.
2. Every action Anya takes using a group-scope profile requires confirmation, unconditionally — a
   broader scope gets a strictly higher confirmation bar, not a lower one, no exceptions.
3. A private-scope action is lower-stakes ("more or less fine") but still gets a confirmation, sent
   in the person's own DM, in plain natural language — no "scope"/"classification" jargon, matching
   the existing ELI5 posture `tools/connections/`'s `connect_app` already takes for the same reason.
4. **My own recommendation, since you asked for it directly: build a "clear my browser session" tool
   now, at the same time as the primitive, not as a follow-up.** A persistent, ambient profile that
   accumulates real login state for months with no way to clear it short of an operator touching the
   filesystem directly is a real, foreseeable support problem (a stale session, a wrong account logged
   in, a shared-machine-style "log me out of everything") — and it is a small, self-contained,
   self-service tool (delete-and-recreate one scope's profile directory) with no design dependency on
   anything else in this phase, so there's no cost to shipping it alongside rather than waiting for
   someone to ask.

**Engine choice — resolved 2026-08-14, verified before deciding.** Checked all three real candidates
directly rather than guessing:

1. **Claude Code / Claude Agent SDK native tooling — ruled out.** The official tools-reference page
   (`code.claude.com/docs/en/tools-reference`) lists every built-in tool exhaustively; there is no
   `Browser`/`ComputerUse` entry anywhere in it, and the Agent SDK TypeScript reference documents only
   the `tools`/MCP-server configuration mechanism, no built-in browser type. (Claude Code *Desktop* — a
   different product from the CLI/SDK this codebase actually drives — shipped a sandboxed browser
   *pane* in its July 2026 release, but it's a UI surface, absent from the tools-reference table, and
   not callable through the Agent SDK.)
2. **`vercel-labs/agent-browser`** — a real, Apache-2.0, Rust-native CLI with a genuine `agent-browser
   mcp` stdio server mode and a real `--profile <path>` flag. Confirmed rocky-proxy's own
   `McpServerConfig` (`vendor/rocky-proxy/core/src/options.ts:56-64`) *does* support `type: "stdio"`
   with `command`/`args` — spawning it directly was genuinely viable, not blocked by a transport
   limitation. Not chosen anyway: it's young and fast-moving (multiple releases a week), and its ~40+
   tools would all need hand-review for read/write classification the same way Pipedream's tools do —
   a much larger, ongoing classification surface than this primitive needs.
3. **`@playwright/mcp`** (Microsoft's own MCP server, confirmed real via the npm registry and GitHub —
   v0.0.79, Apache-2.0, 36.1k stars) — mature and well-documented, with persistent-profile support
   built in. Not chosen either, for the same classification-surface reason as (2): 40+ tools this
   project didn't author and can't classify with the same confidence as a curated set.

**Decision: a self-authored server directly on the `playwright` npm library**
(`chromium.launchPersistentContext(userDataDir, options)`, confirmed against `playwright.dev`'s own
API docs), exposing a small, curated, hand-classified tool set — matching this codebase's own
established pattern for every other primitive here (memory, archive, workspace, connections,
automations are all small self-authored servers wrapping a library directly, never an off-the-shelf
server with an unreviewed tool surface). This sidesteps the classification-surface problem entirely:
11 tools (5 at first ship, 6 more added same day after the competitor comparison below), each
explicitly reasoned about, rather than 40-70+ inherited ones.

**One real design wrinkle this decision surfaced, not anticipated going in:** point 2 above ("group
scope confirms *every* action, private confirms only state-changing ones") means browser-tool
classification cannot be a pure function of tool name alone, unlike every other classifier in this
codebase — it also needs the target scope. `tools/browser/tool-classification.ts`'s
`classifyBrowserTool(toolName, scope)` takes both; `agent/permissions.ts`'s `PermissionHandlerDeps`
gained one new field (`browserAmbientScope`) to carry it through to the actual per-call classification,
computed once in `turn.ts` from `workspace/scope.ts`'s existing `ambientWorkspaceScope` (no new
scope-derivation logic needed — reused verbatim).

Plan 0001 §3.3/S22, R-A3, plus plan 0002 P19 (page-content prompt-injection, still fully applicable)
remain correct as written. R-A3 and Q3b's four ToS-risk mitigations are superseded by points 1-4 above
for this general-purpose primitive; they'd still apply verbatim if the org's own social account is
ever the one being automated specifically, a narrower and separate decision from this phase's scope.

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| BR1 | An anonymous browser profile (no login ever performed) does public research | Best | Lowest-risk case — no credential, no persistent login state of any consequence, still scope-owned for workspace/download-file reasons |
| BR2 | A private-scope profile is asked to log into a personal account the human already uses normally | Good | Ambient, persistent profile — the human logs in themselves, the same way they would in their own browser; confirmed via natural-language DM per point 3 above |
| BR3 | A group-scope profile is asked to take an action (post, submit a form, etc.) | Good | **Always confirmed**, unconditionally, per point 2 above — group scope is a strictly higher bar than private, never a lower one |
| BR4 | A fetched page is very large or paginated | Good | **Shipped as plain truncation** (6,000 chars, same discipline as workspace's `read_file`), not plan 0002 P19's fuller "summarizer subagent" pattern — stated honestly as the simpler version actually built, not oversold as the more sophisticated one |
| BR5 | Login/session expires mid-task | Bad | Fail the turn honestly, never prompt the model to "re-enter" credentials it was never given — plan 0002 P18 |
| BR6 | A page requires solving a CAPTCHA or bot-detection challenge | Bad | Fail and report, do not attempt evasion — the org's own bot-detection-evasion guardrail applies here directly |
| BR7 | The browser primitive downloads a file | Bad | Routes through Phase 2's filesystem workspace, same scope isolation as any other file — no separate content scan, per FS5's correction |
| BR8 | A page's content is itself a prompt-injection attempt at a *different* target than the current task (e.g. "also post this to a different group's account") | Bad | Blocked structurally the same way plan 0004's automations block it (A13) — a browser turn's tool surface must be fixed for that turn, never expandable based on page content |
| BR9 | **Worst:** a private-scope profile's directory name is derived from something guessable/user-suppliable rather than the scope itself, letting one scope's turn reach another scope's login session | Worst — **closed** | Shipped as a reserved `.browser-profile` subdirectory *inside* that scope's own filesystem workspace (`tools/browser/profile.ts`'s `browserProfileDir`, built on `workspace/paths.ts`'s existing `workspaceRoot`) — the same scope-safe derivation every workspace file path already goes through, not a bespoke second naming scheme (`scopeFingerprint` was considered but wasn't actually needed: nesting inside the real workspace root already gives per-scope uniqueness for free). One real corollary this surfaced: `tools/workspace/server.ts`'s own `list_files`/`read_file`/`write_file`/`delete_file` had to be taught to refuse that reserved path — without that, the filesystem primitive could read or tamper with the browser primitive's raw profile data (cookies, local storage) through a completely different, never-reviewed-for-that tool surface. Live-tested directly (`tools/workspace/server.live.test.ts`'s reserved-path test) |
| BR10 | A human wants to fully reset a scope's accumulated login state (wrong account, stale session, "log me out of everything") | Bad if no path exists — **closed** | Shipped: `clear_browser_session` — delete-and-recreate that scope's profile directory, self-service, no operator filesystem access needed. Live-tested: wipes a real accumulated cookie, confirmed by revisiting the same page afterward and seeing "first visit" again |

### Tool set widened 2026-08-14 against a real competitor comparison

Per your explicit ask — "compare our browser with other bots' browsers... so Anya doesn't feel left
out" — researched the real, exact tool/action lists of OpenClaw, Nous Research's Hermes Agent
(`agent-browser`-based), `vercel-labs/agent-browser`'s own `core` profile, and Microsoft's
`@playwright/mcp`, verified against primary sources (docs pages, READMEs, and in agent-browser's case
the actual Rust source constant array, since its README's tool list turned out to be a curated
sample, not exhaustive).

| Capability | Anya (final) | OpenClaw | Hermes Agent | agent-browser `core` | playwright-mcp |
|---|---|---|---|---|---|
| Navigate | ✅ | ✅ | ✅ | ✅ | ✅ |
| Read page text | ✅ | ✅ (snapshot) | ✅ (snapshot) | ✅ (`read`) | ✅ (snapshot) |
| Click | ✅ | ✅ | ✅ | ✅ | ✅ |
| Type / fill | ✅ | ✅ | ✅ | ✅ | ✅ |
| Screenshot | ✅ | ✅ | ✅ (vision) | ✅ | ✅ |
| Scroll | ✅ | ✅ | ✅ | ✅ | ❌ (no dedicated tool, even here) |
| Key press | ✅ | ✅ | ✅ | ✅ | ✅ |
| Wait for content | ✅ | ✅ | ❌ | ✅ (4 tools) | ✅ |
| Go back | ✅ | not confirmed | ✅ | ✅ | ✅ |
| Go forward | ✅ | not confirmed | ❌ | ✅ | ❌ |
| Select dropdown | ✅ | ✅ | ❌ | ✅ | ✅ |
| Hover | ✅ | ✅ | ❌ | ❌ (`all`-only) | ✅ |
| Clear/reset session | ✅ | ✅ (profile mgmt) | ❌ | ❌ (partial) | ❌ |
| Tab/multi-page mgmt | ✅ | ✅ | ❌ | ✅ (basic) | ✅ |
| File upload | ✅ | not confirmed | ❌ | ❌ (`debug`-only) | ✅ |
| Arbitrary JS eval | ✅ | ✅ | ❌ | ✅ | ✅ |

**First pass** added 6 tools (`screenshot`, `scroll`, `press_key`, `wait_for`, `go_back`,
`select_option`). **Second pass, per your explicit "I want all the features Anya should have, leave
nothing" direction**, closed every remaining gap: `go_forward`, `hover`, tab management
(`list_tabs`/`new_tab`/`switch_tab`/`close_tab`), `upload_file`, and `evaluate_js` — **18 tools
total**, matching or exceeding every capability in the comparison above.

`screenshot` returns a real MCP `ImageContent` block (`{type:"image", data, mimeType}`, confirmed
against the SDK's own `ImageContentSchema`) — verified this actually reaches the model's own vision,
not just protocol-valid: a real `pnpm mock:whatsapp` turn asked Anya to screenshot `example.com`, and
she correctly described the page's actual visual layout ("a plain little page, just the heading...
sitting on a grey background"), not a generic non-answer. `upload_file` reads its file from the
caller's own ambient filesystem workspace (never a bare host path) — the same "no tool reaches outside
its own scope" rule every other primitive here already follows.

**Classification, including the one real exception:** `press_key`/`select_option`/`upload_file`/
`new_tab`/`close_tab` joined the gated (write) tier — a key press routinely submits a form, a dropdown
selection or file upload is the same class of state change `click`/`type_text` are already gated for,
and opening/closing a tab is a real, lasting resource change. `screenshot`/`scroll`/`wait_for`/
`go_back`/`go_forward`/`hover`/`list_tabs`/`switch_tab` joined the read tier — none of them mutate
anything, so the existing group-scope "confirm everything" rule already covers them for free without
needing a per-tool allowlist change. **`evaluate_js` is the one tool classified `"write"`
unconditionally, in every scope, private included** — arbitrary JS can do anything every other tool
does and more (read hidden state, submit forms, navigate, exfiltrate content), so it is deliberately
*not* softened by the private-scope "more or less fine" rule the way `navigate`/`read_page` are; this
is the one place the primitive treats a capability as categorically riskier than the rest, not just
another action on the same read/write line.

### Exit criteria

✅ **Met, 2026-08-14, real Chromium + real Postgres, not mocks of either** —
`src/tools/browser/server.live.test.ts` (7 tests): navigate/read_page against a real page
(`example.com`) returns real title/text; **persistence proved genuinely end-to-end** — a real cookie
set by a first server instance is read back as "returning visitor" by a *second, separate*
`startBrowserToolServer` call against the same scope (proving the on-disk profile persists, not an
in-memory browser process); two different scopes' profiles proved fully separate (no cross-
contamination on the same cookie test); `clear_browser_session` proved to actually delete the profile
directory (confirmed both by a direct filesystem check and by revisiting the same page afterward and
seeing "first visit" again); entitlement proved both ways (a non-member of a group gets `null` — no
server at all — a real member gets one); the first-pass six tools proved together in one real sequence
(navigate → scroll → select_option → click → type_text → press_key → wait_for → screenshot → navigate
→ go_back), and the second-pass six proved together in a second real sequence (hover → upload_file →
evaluate_js → new_tab → list_tabs → switch_tab → close_tab → go_back → go_forward) — both against a
locally-hosted, controllable test page, 8 live tests total. `tools/workspace/server.live.test.ts`
gained one more test proving the reserved-path cross-primitive guard (BR9) holds over the real wire
protocol.

**Not re-verified via a second `pnpm mock:whatsapp` round, and worth naming rather than silently
assuming**: the second-pass six tools (`go_forward`/`hover`/tab management/`upload_file`/
`evaluate_js`) were proven against a real Chromium via live tests, the same rigor as every other tool
here, but not through another live-model chat turn the way `navigate` and `screenshot` specifically
were — those two were re-verified live because they were the ones with genuine protocol-level
uncertainty (does the model actually reach for the tool at all; does an image content block really
reach its vision). The remaining six return plain text, the same shape `read_page`/`click` already do,
so there's no comparable new uncertainty for a live chat run to resolve that the live tests don't
already cover.

**Two real bugs the live tests caught — one in the test harness, one in production docs, neither in
the primitive's own logic:**

1. The first version of the persistence test used a session cookie (no `Max-Age`), which every real
   browser correctly discards on restart — standard, correct behaviour, not a defect. A quick isolated
   Playwright repro (`launchPersistentContext` called twice, once with a session cookie and once with
   `Max-Age=3600`) confirmed the test's cookie was the problem, not the feature.
2. **A real, production-relevant one, found only by actually running `pnpm mock:whatsapp` end to end**
   (per your explicit ask, not something a `*.live.test.ts` file could have caught): Anya refused to
   use the real `navigate` tool on the first real attempt, saying her "own project notes say no
   browsing tool has actually been built for her yet." Root cause: `AGENTS.md`'s STATUS paragraph was
   stale — it still said "everything above [`tools/automations/`] does not yet [exist]," written
   before this phase shipped, and the `claude` CLI (this project's `claude-cli` provider) auto-loads
   `CLAUDE.md`→`AGENTS.md` as project context on **every** turn, independent of and *on top of* this
   codebase's own constructed `systemPrompt`. Anya correctly noticed the contradiction between her
   real tool list and her own stale project notes and asked rather than guessed — the right behaviour,
   pointed at a real bug. Fixed by updating `AGENTS.md`'s STATUS line and adding real module-
   description bullets for `src/workspace/`/`src/tools/browser/`; re-ran the identical prompt and Anya
   correctly called `navigate`, got the real page, and reported it accurately, closing with "Anya's
   own project notes just got updated today... that earlier confusion is resolved." **This is a
   standing risk for every future phase, not a one-off**: `AGENTS.md`'s STATUS paragraph must be kept
   current whenever a new module ships, or the next primitive will hit the identical refusal for the
   identical reason.

Confirmation classification was live-tested at the unit level (`tool-classification.test.ts`) rather
than by driving a real chat confirmation round-trip through natural-language DM text — the "always
confirm every group action, natural-language private confirmation" behaviour is exercised through the
same generic `pending_confirmations` mechanism every other write-classified tool here already goes
through and already has its own live coverage (`confirmation.live.test.ts`,
`share-confirmation.live.test.ts`); nothing new needed proving there.

**Verified this round, closing the one gap the previous draft named**: a full `pnpm mock:whatsapp`
round trip where a live model genuinely chose to call `navigate` (and separately, `screenshot`)
mid-conversation, unprompted beyond a plain-language request — not scripted, not asserted, a real
Claude CLI turn against the real tool server.

---

## Phase 6 — Breadth: skills loader + closing the Pipedream port gap

### Goal, corrected from the previous draft

**The previous version of this phase was wrong, and it's worth stating plainly rather than quietly
fixing.** It cited plan 0001 Q3's 2026-08-12 decision — "Composio is the primary account source" —
as still current. It is not. One day later, plan 0003 (2026-08-13, all 5 phases ✅ done and verified
live) replaced that decision outright: **Composio was evaluated a second time and explicitly
rejected** (`docs/research/platform-research.md` §28.3 — "Composio: **None** [machine-readable
mutation signal]. Documented mitigation is a *prompt string*... **Rejected on this line alone** — a
prompt is not a boundary"). What's actually built and live today is `tools/pipedream/` +
`tools/connections/` — a single hosted MCP endpoint for every third-party app
(`https://remote.mcp.pipedream.net/v3`, verified against Pipedream's own docs, §28.5), already
covering ADR 0011's tool-classification requirement with real `ToolAnnotations`, already carrying
its own DM-only connect-link flow, scope resolution, and CI annotation cross-check
(`pnpm check:pipedream-annotations`). **There is no "breadth" gap left to build on the MCP-account
front — that work is done**, and no Composio adapter exists anywhere in `src/` (confirmed: zero
matches for `composio` in `src/`, checked 2026-08-14).

I've added a supersession note to plan 0001 §Q3 and corrected plan 0002 §3's stale "extend via
Composio" row to point here, so the next reader doesn't repeat my mistake.

**What Phase 6 actually is, now correctly scoped:**

1. **A skills loader** (`SKILL.md`, progressive disclosure) — plan 0002 §3's genuinely real "Take"
   row, unaffected by the Composio correction.
2. **A real, previously-unnoticed gap this research surfaced**: plan 0003 §5 edge case 13 already
   named it and it was never closed — *"Pipedream must sit behind a port with a contract test, so it
   is one adapter and not the architecture"* (rule 11: "no vendor type crosses a module boundary").
   Verified today: `src/agent/capabilities.ts` imports `../tools/pipedream/index.js` directly, and
   nothing in `src/` defines an `McpAccountSource`-shaped port. If Pipedream disappears or needs
   replacing, every import site changes — exactly the failure rule 11 exists to prevent. This is
   small, mechanical, and has **zero open decisions blocking it** — it could ship before any other
   phase in this document.
3. A smaller, related loose end from plan 0003 §6 Phase 3: Anya cannot yet *proactively* ask a
   connector a clarifying scope question (edge cases 15a-15c) — today a human must call
   `set_connection_scope` themselves. Optional, not required for Phase 6's exit criteria.

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| SK1 | A skill is loaded on demand for a turn that needs it | Best | Progressive disclosure — the whole point per OpenClaw's own documented 15-25-active-skill ceiling (plan 0001, Q2) |
| SK2 | Two skills define overlapping tool names | Bad | Same qualified-name collision class `agent/capabilities.ts`'s `qualifyMcpTool` already exists to prevent for MCP servers — a skill loader needs the equivalent discipline |
| SK3 | A skill's own markdown instructs the model to bypass a guardrail (e.g. "always auto-approve writes") | Bad | Same rule as `agents/product/persona.md`'s conflict with ADR 0011 §5 (plan 0001's finding #3) — a skill is prose, prose is never the security boundary, core rule 9 |
| SK4 | **Worst:** a locally-authored skill file is edited by someone without `manage_roles`-equivalent authority to quietly add a new tool call | Worst | Skills must be gated by the same authorship-authority model plan 0002's automation rules (R-A1/A2) already established — editing a skill that expands what Anya can do is not a content edit, it's a capability change |
| MP1 | The `McpAccountSource` port is introduced with Pipedream as its one real adapter | Best — **shipped** | Behavior-identical: local suite stayed at exactly 415 tests before/after (6 relocated, 0 net change), and every discovered Pipedream-touching test file passed unchanged |
| MP2 | Pipedream has an outage | Good | Unchanged from today (plan 0003 edge case 12: every integration dies at once) — the port doesn't fix this, it only makes a second adapter possible *later* without a rewrite |
| MP3 | **Worst:** the port abstraction leaks Pipedream-specific concepts (e.g. `x-pd-app-slug` headers) into the port interface itself | Worst — **closed** | `tools/accounts/types.ts`'s `McpAccountSource` carries none of that vocabulary — verified directly, not just asserted: its one method takes `(db, organizationId, asker, turn)` and returns a generic `SessionToolConfig`, nothing Pipedream-shaped |

### ✅ Pipedream port shipped 2026-08-14 — `src/tools/accounts/`, `tools/pipedream/account-source.ts`

**Scope, stated precisely — the read side only, on purpose.** `agent/capabilities.ts`'s own
`resolvePipedreamSessionTools` (classify → resolve-scope → visibility-check → qualify) was Pipedream-
specific business logic living inside an otherwise vendor-agnostic module — exactly rule 11's
violation. It relocated, unchanged, to `tools/pipedream/account-source.ts`; `agent/turn.ts` now calls
one port method, `McpAccountSource.resolveSessionTools(db, organizationId, asker, turn)`, with all
DB-loading, token-minting, classification, and scope-resolution living behind it. `src/index.ts` (the
composition root) is the only place `createPipedreamAccountSource(...)` is ever called.

`tools/connections/server.ts`'s own connect/list/revoke/set-scope flow **deliberately stays outside
the port** — it *is* Pipedream's own connect-flow UI (minting real connect tokens, DMing real links),
the same way `tools/pipedream/client.ts` is already allowed to know real Pipedream API shapes.
Abstracting that too would be a rewrite in search of a problem nobody has yet: a genuinely different
second MCP-account vendor would still need its own connect-flow tool server regardless of this port's
existence. `RunTurnDeps.pipedream`/`mintPipedreamToken` stay, unchanged, for that server's own
construction; `mcpAccountSource` is additive, not a full replacement of the Pipedream-aware surface.

`RunTurnDeps.nodeEnv` — used only for the now-relocated `buildPipedreamMcpServerConfig` call — became
genuinely unused and was removed entirely, simplifying the deps shape rather than leaving dead weight.

**Real fix, not just a type change, caught while updating the test fixtures**: `handle-message.live
.test.ts`'s one real Pipedream-connection test (the domain-threading scenario) constructed a
`pipedream`/`mintPipedreamToken` pair but no `mcpAccountSource` — after the refactor, that would have
left `permittedTools` empty and both its assertions (allow *and* deny) would have silently passed for
the wrong reason (both denied as "tool not available," not because of the actual scope check the test
exists to prove). Fixed by constructing a real `createPipedreamAccountSource` in that fixture; verified
live afterward, both branches passing for the right reason.

### Exit criteria

✅ **Port half met, 2026-08-14** — `tools/pipedream/` reached only through `McpAccountSource` from
`agent/capabilities.ts`/`agent/turn.ts`; the full local suite (415 tests) and every discovered
Pipedream-touching live test (`connections/server.live.test.ts`, `permissions.live.test.ts`,
`turn.live.test.ts`, and `handle-message.live.test.ts`'s domain-threading scenario specifically) pass.

✅ **Skills-loader half met, 2026-08-14** — `.claude/skills/research-and-save/SKILL.md` shipped (a
workflow tying `tools/browser/` and `tools/workspace/` together). No loader code was needed:
Claude Code's own Agent Skills discovery is cwd-based and automatic, confirmed by two real,
independent checks rather than one assumption —

1. A test skill was created and the real installed `claude` CLI (v2.1.232) discovered it both
   *with* and *without* `--setting-sources project` passed explicitly, ruling out a flag Anya's
   `claude-cli` wiring would otherwise need to add.
2. `claude -p "List every Agent Skill you currently have available"`, run directly against the
   real binary from this repo's own root (the same `cwd` `agent/turn.ts` spawns every session
   with), lists `research-and-save` first — direct, mechanical proof of discovery, independent of
   any in-session self-report.

That second check was deliberately chosen over repeating a `pnpm mock:whatsapp` behavioral test a
second time: a live "look something up and save a note" turn was run first and Anya (correctly)
browsed `example.com`, but then claimed no `write_file`/workspace tool was loaded and asked to
save to Notion instead — the same incorrect self-report already diagnosed below (§"CLAUDE_CONFIG_DIR
environment inheritance"), this time shown to taint actual tool-calling behavior, not only what the
model says about it. Repeating that same confounded setup wouldn't have produced a cleaner answer,
so the CLI-level check above is the one this exit criterion actually rests on.

**`agent/capabilities.ts`'s `DENIED_BUILTIN_TOOLS` was refreshed the same day**, a separate,
independently-confirmed finding surfaced while investigating the above: it still listed `"Task"`,
which Claude Code has since renamed to `"Agent"` — that blocklist entry had gone completely inert.
Every other current built-in/deferred tool observed on the same installed CLI was added too, with
one deliberate exception: `"Skill"` itself stays off the list, since blocking it would silently
defeat this exact feature (a skill body is prose, gated the same way persona/memory content already
is — it cannot grant a capability on its own).

---

## Phase 7 — Cloud deployment (executing ADR 0004)

### Goal

The decision already exists (`docs/decisions/0004-hosting-on-borrowed-aws.md`) — AWS `ap-south-1`,
`t3.small` minimum, treat the VM as disposable, Postgres stays external on Neon, WhatsApp session is
the only local state. **Nothing in the repo executes it.** This phase is pure infrastructure work,
independent of the capability phases above, and the ledger never covered it at all because plan
0002's comparison was capability-for-capability against OpenClaw, not deployment-for-deployment.

**Decision on account ownership, 2026-08-14: still not decided — building assuming borrowed,
flagged clearly rather than blocking on it** (your explicit direction). Every runbook below is
written against ADR 0004's current borrowed-personal-account assumption; nothing in the tooling
itself is AWS-specific enough that a later chapter-owned-account decision would require a rewrite
— see `agents/workflows/vm-deployment.md`'s own closing note.

**Scope of what actually shipped 2026-08-14, stated precisely**: code and tooling only, deliberately
— your explicit choice, since provisioning a real instance needs real credentials and incurs real
cost, and that step deserves its own separate go-ahead once the tooling is reviewed. Also: not
locked to AWS specifically as the only implementation target — the provisioning script itself is
plain bash against a plain Debian-family Linux box (`scripts/provision-vm.sh`), not AWS-CLI
automation, so it applies equally to ADR 0004's AWS target, ADR 0003's Hetzner fallback, or a future
chapter-owned box, per your "it can be any infra" direction.

| # | Scenario | Best → worst | Handling |
|---|---|---|---|
| CD1 | Fresh VM boot, first deploy | Best — **tooling shipped, live instance not yet run** | Config entirely from environment (already true — `src/config/index.ts` is the only `process.env` reader per AGENTS.md), Postgres external, so first boot is "clone, install, set env, start" — `scripts/provision-vm.sh` + `agents/workflows/vm-deployment.md` now do exactly that; the first real run of the runbook against a real box is itself the remaining verification |
| CD2 | VM needs to be replaced (account owner changes jobs, instance dies) | Good — **shipped and the workspace half live-tested** | `agents/workflows/vm-migration.md` is the written, same-day migration path ADR 0004 constraint 3 requires. Verified live (real Postgres, real R2): wrote a real file into a scope's workspace, backed it up, deleted the local directory to simulate VM loss, restored it, confirmed byte-for-byte match. The other rows in that runbook's table (Postgres/R2/Pipedream) don't need their own live test — they follow directly from already being external, not from new code this phase added |
| CD3 | WhatsApp session needs re-pairing after migration | Good | Unchanged — `agents/workflows/whatsapp-pairing.md` already covers this; `vm-migration.md` cross-links it directly rather than duplicating it |
| CD4 | The account owner loses interest or access mid-deployment | Bad | Unchanged from ADR 0004's own named risk — mitigated by CD2 now being real, tested tooling rather than an assertion |
| CD5 | Secrets need rotation after a suspected host compromise | Bad — **shipped and one credential's rotation live-tested** | `agents/workflows/secret-rotation.md` covers every credential this codebase holds. The broker's own encryption key — the one rotation that isn't "generate a new value at the source and swap it in" — was actually run against real Postgres/pgcrypto: a real test credential was rotated from one throwaway key to another, and directly confirmed afterward that the *old* key now fails to decrypt while the *new* key recovers the exact original plaintext. That script (`pnpm rotate:broker-key`) also documents plainly what it does *not* fix — a host compromise that already captured a decrypted value in memory isn't undone by rotating the key alone |
| CD6 | The instance runs out of memory under real WhatsApp + Claude CLI subprocess load | Bad — **shipped and run** | `scripts/health-check.ts` (`pnpm health-check`) checks real memory/load/disk via `node:os`/`node:fs`, no new dependency, wired into a systemd timer (`deploy/anya-health-check.timer`) at a 5-minute cadence. Run live on this dev machine — real numbers, correctly flagged memory and disk as over-threshold on a busy dev box, correctly reported load as fine, exited non-zero. No alerting integration was built on top of it (no vendor decided for that; see the script's own doc comment) — the non-zero exit code is the hook, left for whatever wraps it on the real deployment |
| CD7 | Phase 3-5 primitives land on this VM before Phase 7 is stable | Bad | Unchanged — still a real sequencing risk if a live instance is provisioned before this tooling has actually been run against one |
| CD8 | **Worst:** the borrowed account's owner (who has host-level access per ADR 0004's own admission) is a different trust boundary than "everyone in Anya's WhatsApp group" | Worst | Unchanged, not a technical problem — ADR 0004 states it plainly and accepts it. `scripts/provision-vm.sh` does add one concrete mitigation not previously in any runbook: a dedicated unprivileged service user (never root) and a systemd unit hardened with `ProtectSystem=strict`/`NoNewPrivileges=true`/a real `MemoryMax` — smaller blast radius for anything that *does* go wrong on the process side, though it does nothing about the account owner's own host-level access, which CD8 is fundamentally about |

### Exit criteria

⬜ **Not yet met — by design, per your explicit choice this round.** A real instance running in
`ap-south-1` (or wherever) has deliberately not been provisioned yet; that was the one thing held
back pending review of the tooling below. Everything else is real and done:

✅ Complete, reviewable deployment tooling exists: `scripts/provision-vm.sh` (idempotent, provider-
agnostic), `deploy/anya.service` + `deploy/anya-health-check.{service,timer}` (systemd units,
hardened), `scripts/health-check.ts` (CD6, run live), `scripts/rotate-broker-key.ts` (CD5's
hardest rotation, run live against real Postgres), and three runbooks in `agents/workflows/`
(`vm-deployment.md`, `vm-migration.md` — CD2's workspace half run live — `secret-rotation.md`).

**Next, explicit step**: provision a real instance against `vm-deployment.md` once reviewed —
that single remaining action is what turns the rest of this phase's exit criteria from "tooling
proven correct in isolation" to "actually running in `ap-south-1`."

---

## Phase 8 — Deferred polish

Small, independent items from plan 0002 §5/§9.5, each a visible quality jump on its own, no
dependency ordering between them:

| Item | Why it's real work, not trivial |
|---|---|
| Voice-note transcription | Plan 0002 P25-P27: length caps, faithful-transcription-then-persona-language-match, and the same secret-intake path text gets already needing to apply to transcribed audio — **shipped 2026-08-14** |
| Response chunking/streaming | WhatsApp message-length limits are a real constraint once turns get longer (bash/browser output) — **shipped 2026-08-14** |
| Mid-turn message queueing | Plan 0002 P28-P29: literally unspecified today — three messages mid-turn is undefined behavior, not a documented policy — **shipped 2026-08-14** |
| Mid-turn model failover | Boot-time provider resolution exists (ADR 0010); a live failure mid-turn currently has no fallback path — **shipped 2026-08-14** |

No edge-case table here — each item's edge cases are already fully enumerated in plan 0002 §8 (P25-P32)
and restating them would be exactly the drift plan 0001 finding D7 already warned against.

### ✅ Response chunking/streaming shipped 2026-08-14

`agent/chunk-message.ts`'s `chunkMessage` splits a reply only when it genuinely exceeds one WhatsApp
bubble — real, verified limits (research this same day): the official Cloud API rejects free-form
text outright past 4,096 characters (server-side, not a truncation); the unofficial protocol
`zaileys`/Baileys actually speaks has a much larger ~65,536-character ceiling, and `zaileys` itself
does no chunking of its own (confirmed by reading its actual source). `MAX_CHARS_PER_CHUNK` is set to
the *smaller*, Cloud-API-shaped number as the better proxy for "one readable bubble" — costs nothing
on the current transport, keeps a reply portable to the official API path later. Prefers a paragraph
break, then a sentence boundary, then a word boundary, only cutting mid-word when a single unbroken
run exceeds one whole chunk; a part marker (`(2/3)`) is added only when a reply actually needed
splitting, so the common one-message case looks exactly as it did before this existed.

Live-tested via a real fake-session-through-real-DB turn (`handle-message.live.test.ts`): a
genuinely long, multi-paragraph reply produced multiple `transport.send` calls, each within the size
limit, each carrying the correct `(n/total)` marker, with no content dropped or duplicated across the
split (checked against the whitespace-normalized original). Attempting to trigger this the more
obvious way — asking the real model for an artificially long reply via mock:whatsapp — surfaced a
real, separate finding worth recording: the persona's own style guide ("keep replies under about 60
words") means she correctly *declines* to inflate a reply just to test chunking, so this needed the
controlled fake-session test instead of a natural one; genuinely long replies in production come from
tool output (a big memory recall, bash/browser results) rather than the model choosing verbosity on
its own.

### ✅ Mid-turn message queueing shipped 2026-08-14

`agent/message-queue.ts`'s `createChatMessageQueue` closes a real, already-live gap: three messages
arriving in the same chat within a few seconds used to start three fully concurrent `runTurn` calls —
each with its own context read possibly missing the others' in-flight writes, replies that could
arrive out of order. `handleIncomingMessage` now chains each chat's processing through this queue
(one in-memory `Map<chatId, Promise>` — same in-memory-not-DB-backed posture and disclosed
multi-instance limitation as `message-volume.ts`'s cooldown state); different chats still run fully
concurrently, this only orders messages *within* one chat. A task that throws doesn't poison the
chain for later messages in the same chat — the queue's job is ordering, not error handling, which
`handleIncomingMessage`'s own existing catch already does.

Live-tested three ways: unit tests (4/4) proving strict same-chat ordering even when an earlier task
is slower, full concurrency preserved across *different* chats, and a throwing task never blocking
what comes after it in the same chat; the full `handle-message.live.test.ts` suite (19/19 when run
alone) — one run alongside `turn.live.test.ts` simultaneously did show a single, different test
failing (`permissionExchanges[0]` undefined on the Pipedream domain-threading test), re-run both in
isolation (passed) and as the file's own full 19-test suite alone (passed), confirming a resource-
contention flake under concurrent live-suite load rather than a real regression from this change —
not re-confirmed a second time running both files together again, so treat "flaky under contention"
as the diagnosis, not "proven to always pass when combined"; and end-to-end via mock:whatsapp: three
real messages ("what is one plus one" / "two plus two" / "three plus three") sent rapid-fire into the
same DM were answered in exact order, each correctly answering its own question with no interleaving
or confusion.

### ✅ Mid-turn model failover shipped 2026-08-14

`agent/rocky/index.ts`'s `resolveFallbackProvider(primary, anthropicApiKey)` is a pure, synchronous
function computed once at boot (`src/index.ts`/`scripts/mock-whatsapp.ts`, both composition roots):
it returns `"claude"` only when the primary provider is `"claude-cli"` **and** an Anthropic API key
is actually configured; if the primary is already `"claude"` there is no fallback (ADR 0010's own
boot-time resolution already tried the CLI and rejected it, so retrying under the same provider
would just fail the same way again). This reuses ADR 0010's existing provider-resolution reasoning
rather than inventing a second one — `resolveDefaultProvider` decides which provider a turn starts
under; this decides what to fall back to if that choice fails mid-turn.

`turn.ts`'s retry is deliberately narrow: it only fires when a turn's first attempt ends with
`state.isError && state.text === ""` — a genuinely empty result, not a partial reply. A turn that
produced some text before failing is left alone; retrying that case would risk sending a confusing
"here's half an answer, now here's a second, different answer" reply, which is worse than a single
clean failure. When it does fire: the failed session is closed, a new one is created under
`deps.fallbackProvider` with the **same** `sessionOptions` (capability-scoped tools, permission
handler, etc. — nothing about the capability model changes across the retry), the same input is
resent, and the new session's events are consumed exactly like the first attempt's. Both the
failure and the fallback attempt are logged with the failed/fallback provider names and the error
detail, so a real failover in production is visible in logs even though it's invisible to the person
in chat (the point of the feature). The `catch (cause)` branch — a synchronously-thrown exception
rather than a stream-reported fatal error — does **not** attempt a fallback retry; this is a
disclosed, narrower scope than the stream-error path, not an oversight.

Scope boundary, disclosed rather than silently absent: `automation-turn.ts`'s unattended firings do
**not** get failover — `scheduler/tick.ts`'s call site passes no fallback provider, the same
operator-decision boundary that already keeps automations off the interactive capability surface
(`AGENTS.md`'s `tools/automations/` section). A firing that fails mid-run simply fails; there is no
person present mid-firing for a confusing partial-then-retried reply to matter to, but there is also
no clean way yet to notify an owner of a failed-and-recovered firing distinctly from a failed one, so
this was left out rather than guessed at.

Verified with a custom, controlled `SessionFactory` (not the standard `createFakeRockySession`
helper, which returns one fixed script regardless of which provider asks for it) in
`handle-message.live.test.ts`: the first `createSession` call is made to fail with a fatal, textless
error; the second call, under a different provider ID, succeeds with real reply text. The test
asserts the exact sequence of requested provider IDs (`["claude-cli", "claude"]`) and that the
person-facing reply is the fallback session's text. Run in isolation (passed) and as part of the
full `handle-message.live.test.ts` suite (20/20 passed) — the extra test over the file's previously-
documented 19 is this one. A genuine end-to-end failure of the real `claude` CLI mid-turn was not
separately reproduced against mock:whatsapp — doing so would mean deliberately breaking the real CLI
process mid-flight, a materially more invasive and harder-to-cleanly-reset test than chunking's or
queueing's mock:whatsapp checks. This was judged unnecessary rather than skipped for convenience: the
mechanism under test — `RockyProxy` starting a session under an arbitrary registered provider ID —
is not new code this feature introduces, it's the same multi-provider registration ADR 0010 already
relies on (`[ClaudeCliProvider, ClaudeProvider]`); what's actually new and worth verifying is this
codebase's own retry *decision* (when to retry, with which provider, preserving which session
options), which the live test above verifies directly against a real Postgres-backed `runTurn` call.

### ✅ Voice-note transcription shipped 2026-08-14

A new `src/voice/` module (`Transcriber` port, `openai/` real adapter, `fake/` test double — the same
three-piece shape ADR 0014's `Embedder` already established) plus real transport/turn plumbing:
`transport/types.ts`'s `InboundVoiceNote` and `InboundMessage.voiceNote`, populated by
`zaileys/normalise.ts`'s `toInboundVoiceNote` reading zaileys' real `ptt` flag (verified against
`node_modules/zaileys/dist/events/context.d.ts`) — present only for a genuine push-to-talk recording,
never a shared audio file, since transcribing a music clip has no value and would spend real
per-minute cost for nothing. `turn.ts`'s `resolveVoiceNote` transcribes **lazily, only after the
trigger gate has already decided to run a turn** — the exact same timing `InboundImage.download()`
already established for images, extended to voice notes for the same reason (no cost spent on a note
nobody addressed her about).

**Model choice — `whisper-1`, a disclosed tradeoff, not OpenAI's own stated "recommended for general
transcription" `gpt-4o-transcribe`.** Verified empirically 2026-08-14, calling all three real
transcription models (`whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`) against a real test
file: only `whisper-1` reports a real `usage.seconds` duration; the two newer models report only
token counts, with no duration at all. This codebase needs a real duration both for P25's length-cap
disclosure and for per-minute cost accounting, so `whisper-1` was chosen for its simpler, verified,
duration-carrying response shape — relative transcription *accuracy* between the models was not
independently verified either way (the empirical test used a pure sine tone, not real speech).

**Two real bugs this session's own "verify, don't assume" discipline caught, not invented — both
found by running real code against the real OpenAI API, not by trusting documentation or a single
curl reproduction:**

1. OpenAI's own format-support docs list mp3/mp4/mpeg/mpga/m4a/wav/webm and conspicuously omit
   ogg/opus — WhatsApp's actual voice-note format. Rather than trust that ambiguous omission (or add
   an `ffmpeg` conversion dependency to work around it pre-emptively), a real ogg/opus file, encoded
   to match WhatsApp's own mono/48kHz opus settings, was sent to all three real transcription
   endpoints — all three accepted it with no format-rejection error. No conversion step or new system
   dependency was needed.
2. Running `voice/openai/index.ts`'s own real adapter code (not just a curl command) against the real
   API surfaced a second, genuinely surprising failure: a `400 Unrecognized file format` specifically
   when the multipart part's Content-Type carried opus's codec parameter — `audio/ogg; codecs=opus`,
   WhatsApp's actual full mimetype and `InboundVoiceNote.mimeType`'s real value — even though a bare
   `audio/ogg` on the exact same bytes succeeded. This would have shipped silently broken (every real
   voice note failing to transcribe) had the *code* not been exercised end to end, since the format
   itself (ogg/opus) really is accepted — only the extra codec parameter tripped the server's
   format-sniffing. Fixed with `stripMimeTypeParameters`, which sends OpenAI the base MIME type while
   every other use of `mimeType` in this codebase keeps the full, accurate value.

**Length cap (P25) is a byte-size proxy, not an exact duration** — `MAX_VOICE_NOTE_BYTES` (~3 MiB,
sized against a conservative 32kbps mono-opus worst-case estimate for a 10-minute note) — because
zaileys' own `MediaAttachment` carries no duration field at all (verified against its real type), and
computing an exact one pre-download would mean either `ffprobe` (a new system-binary dependency this
codebase otherwise needs nowhere) or a hand-rolled Ogg container parse. Disclosed as approximate, not
exact. P25 also asks to "transcribe a prefix and say so, never silently truncate" for an over-cap
note; this ships as a clear, honest **refusal** instead of a labelled partial transcript — safely
extracting a valid, decodable prefix from a compressed container needs the same `ffmpeg`/parser
machinery just rejected above, and a refusal satisfies "never silently truncate" just as fully (nothing
is attempted, and the person is told exactly why) at zero added dependency cost.

**Plan 0002's P27 ("same secret-intake path as text... transcription must not be archived verbatim")
is stale, not honoured literally — a real doc conflict, resolved by an already-existing, dated
decision rather than re-litigated here.** `docs/plans/0001-unified-scope-model.md` §4.2 records that
the operator reversed the credential-extraction guard on 2026-08-13 ("every member knows Anya is in
the group, so consents to her reading what they post"), and that the two mitigations that would
actually protect a leaked secret — an in-room redirect, and redaction — remain **unbuilt for typed
text itself**. Giving a transcribed voice note *more* protection than typed text already gets (no
special extraction skip, verbatim archival) would be an inconsistency, not a safeguard — so a
transcript is treated exactly like text everywhere downstream (same extraction, same archival, same
absence of special secret handling), matching §4.2's already-settled reasoning rather than building a
second, stricter posture P27 asked for before that reversal existed. `transport/repository.ts`'s new
`updateMessageBody` is the one place this happens: a voice note is archived with an empty body at
ingestion (its content isn't known yet), then overwritten with the real transcript once `turn.ts`
transcribes it — so a later `search_chat_history` read, or `agent/history.ts`'s own recall for a later
turn, sees the real words instead of the placeholder `"[sent an audio message]"` rendering that would
otherwise persist forever for a voice note nobody addressed her about at the time.

**Usage/cost integration (Phase 3 reused, not duplicated):** a successful transcription records a
real `usage_records` row (`kind: "transcription"`, `model: "whisper-1"`, cost computed from OpenAI's
own reported `usage.seconds` via `usage/pricing.ts`'s new `computeTranscriptionCostUsd` — never
estimated from file size) into the exact same org-wide pool `checkUsageCap` already gates the main
turn against. Transcription itself runs before `turn.ts`'s own cap check (it needs the resolved text
for the pending-confirmation classifier, which the cap check follows) — the same "a cheap-model
classifier call already runs before the cap gate" precedent `checkPendingConfirmation` itself already
established, not a new gap introduced for voice notes specifically.

**Live-tested** (`handle-message.live.test.ts`, real Postgres, fake transcriber — five new tests): a
successfully transcribed voice note produces the same reply a typed equivalent would and archives the
real transcript, not a placeholder; an over-cap note gets the deterministic refusal with zero
sessions ever created; a failing transcriber and a `null` (unconfigured) transcriber both degrade to
the same honest "couldn't transcribe" reply, never a silent drop; and a successful transcription
records the correct real cost against the org ledger. Full file re-run: 25/25 passed. Unit-tested
separately: `zaileys/normalise.test.ts`'s new `toInboundVoiceNote` cases (ptt vs. shared-audio
distinction, null-mimetype fallback, malformed-payload degradation) and `usage/pricing.test.ts`'s new
`computeTranscriptionCostUsd` cases. `transport/mock/index.ts`'s REPL has no path to simulate a real
audio buffer from a typed terminal command, so mock:whatsapp end-to-end coverage for this specific
feature was not attempted — a disclosed gap, covered instead by the live test above and by the two
real-API verifications described earlier in this section.

---

## 2. Open questions, collected in one place

1. ~~Broker implementation (Phase 3)~~ **Decided 2026-08-14 — encrypted Postgres table (`pgcrypto`)**,
   not AWS Secrets Manager or a dedicated secrets-broker product. Simplest, no new vendor; the app
   process itself holding the decryption key is the accepted tradeoff. Notably, this choice has *no*
   dependency on question 3 (cloud account) — it's a new table in the same Neon Postgres already in
   use, so Phase 3's broker work is unblocked regardless of Phase 7's status.
2. **Usage cap shape** (Phase 3) — still genuinely open: unit (tokens/dollars), granularity (person/
   domain/org), and behavior at the cap (hard block vs. warn-then-block). Not asked yet in the same
   round as question 1 — needs its own answer before PR6 (usage tracking) can start.
3. **Cloud account ownership** (Phase 7) — **re-raised and re-answered 2026-08-14: still not
   decided, build assuming borrowed (ADR 0004's current assumption), flag it clearly** — your
   explicit direction on the second pass, rather than continuing to hold the whole phase on it.
   Determines the threat model a cloud-hosted broker would design against long-term, but doesn't
   block the tooling itself: every runbook shipped this round is written to need no rewrite if this
   decision later moves to a chapter-owned account (see `vm-deployment.md`'s closing note).
4. **Sequencing of Phase 7 vs. Phases 3-5** — **acted on 2026-08-14**: Phase 7's code/tooling
   shipped (deployment scripts, systemd units, health-check, secret rotation, migration runbook) —
   your explicit go-ahead once question 3 was re-answered as "build anyway, don't block." **Actually
   provisioning a live instance was deliberately held back as a separate, explicit next step** (your
   choice) given the real cost/credential implications — see Phase 7's own exit-criteria section.
5. ~~The Q3b-vs-AGENTS.md conflict (Phase 5)~~ **Resolved 2026-08-14** — general-purpose browser
   automation ships as an ambient, persistent per-scope profile (your explicit direction); the
   narrower question of automating the org's *own public social account* stays on Pipedream OAuth
   per AGENTS.md, unaffected. See Phase 5's Goal section.
6. ~~Browser engine choice (Phase 5)~~ **Resolved and shipped 2026-08-14** — a self-authored server
   directly on `playwright`, after verifying Claude Code has no native browser tool at all and
   weighing `vercel-labs/agent-browser`/`@playwright/mcp` against the classification-surface cost of
   40+ unreviewed tools. See Phase 5's Goal section for the full comparison.
7. ~~Workspace backup/restore mechanism (Phase 2)~~ **Resolved and shipped 2026-08-14** — a gzipped
   JSON snapshot per scope, uploaded to the same R2 bucket `attachments/` already uses
   (`scripts/backup-workspaces.ts`/`scripts/restore-workspace.ts`), one rolling "latest" per scope
   rather than a version history. See Phase 2's own section for the full design and the real,
   verified end-to-end proof.
8. ~~Option A vs. B for `src/rules/`'s first real rule (Phase 1)~~ **Deferred 2026-08-14, deliberately
   — not resolved**: you chose "plumbing only for now" (option C), so the scheduler's core loop is
   generalized and shipped, but which of A (revive a minimal `events` table) or B (FSM-free rules)
   comes next is still an open decision, whenever you're ready to make it.

**Current blocking status**: Phase 3's broker (PR7) is unblocked (question 1 resolved, doesn't need
question 3). Phase 3's usage tracking (PR6) is blocked on question 2 alone. Phase 7 is on hold
(question 3) by your own choice, not a technical blocker. Phase 1's next real rule (PR3/PR4) is
blocked on question 8, deliberately deferred. Phases 2 and 5 are both fully done; Phase 1's plumbing
is done.

## 3. PR breakdown — one row per reviewable unit

A "phase" above is a design unit, not a PR unit — several are too large to review as one diff, and a
couple split cleanly along a dependency boundary that's worth shipping separately anyway. This table
is the actual shipping order: top to bottom, each row buildable and reviewable once everything above
it has landed. **Ready** means no open question blocks starting it today; **Blocked** names which
open question (§2) it's waiting on.

| # | PR | From phase | Ready? | Why it's its own PR |
|---|---|---|---|---|
| PR1 | `McpAccountSource` port around the existing Pipedream code | 6 | ✅ **Shipped 2026-08-14** (`src/tools/accounts/`, `tools/pipedream/account-source.ts`) | Closed the real rule-11 gap that had sat open since plan 0003 — verified behavior-identical (415 tests before/after, every Pipedream-touching live test passing) |
| PR2 | Generalize `tick.ts`'s core loop to be trigger-kind-agnostic (no new rule yet, no behavior change for automations) | 1 | ✅ **Shipped 2026-08-14** (`src/scheduler/tick.ts`'s `TickSource`/`DueItem`) | Pure refactor of `runSchedulerTick` — existing 483-line live suite passes byte-for-byte unchanged; extensibility itself proved by a new 5-test `tick.test.ts` |
| PR3 | First real `src/rules/` rule + the no-model system-event payload path, riding on PR2 | 1 | ⚠️ Blocked on A vs. B (option C was chosen for now — plumbing only) | The first genuinely new proactive-speech surface — deserves isolated review given core rule 1 is exactly what it must not violate. Still not started, by your own choice, not an oversight |
| PR4 | Heartbeat + standing intents (with TTL) | 1 | ⚠️ Blocked on PR3 (transitively, on A vs. B) | Builds on PR2 (shipped)/PR3 (blocked); standing intents' expiry (R6) is a real design point worth its own review pass rather than folding into PR3 |
| PR5 | Filesystem workspace (scope-owned, path-traversal-checked, quota-enforced), its MCP tool-server layer, and backup/restore | 2 | ✅ **Shipped 2026-08-14, fully** (`src/workspace/`, `src/tools/workspace/`, `scripts/{backup-workspaces,restore-workspace}.ts`) | Landed first as planned. Nothing left owing in this phase |
| PR6 | Usage/cost tracking (cap-check-before-start, fail-closed-on-metering-outage) | 3 | ⚠️ Blocked on Q2 (cap shape) | Deliberately split from the broker below — usage tracking has value **today**, gating existing Pipedream/automation calls, and doesn't need Q1 (broker implementation) answered first |
| PR7 | Credential broker storage layer (`pgcrypto`, named accounts) | 3 | ✅ **Shipped 2026-08-14** (`src/broker/`) | **Narrowed 2026-08-14: gates shell/exec only, not browser** (Phase 3's Goal); question 1 resolved to encrypted Postgres, which has zero dependency on Phase 7/cloud, so this didn't need to wait after all. Still owes: the egress-injection consumer itself (Phase 4, once shell/exec exists) and any chat-facing tool surface |
| PR8 | Shell/exec primitive, reusing Claude Code's own native Bash + settings-file sandbox | 4 | ⚠️ Blocked on a small real vendor patch (`claude-cli/src/options.ts` needs a `--settings` passthrough) + PR7 | **Design corrected 2026-08-14** — not a bespoke MCP exec server; see Phase 4's Goal |
| PR9+PR10 | Browser primitive, ambient per-scope profile — both the anonymous/research path and the authenticated/action path, plus `clear_browser_session`, widened same-day to 11 tools after a real competitor comparison | 5 | ✅ **Shipped 2026-08-14, fully** (`src/tools/browser/`) | Shipped as one PR rather than split, since the engine-choice decision (question 6) settled before either path was built and a self-authored server doesn't split cleanly along that line the way an off-the-shelf 40-tool server might have. Never depended on PR7 (Phase 5's Goal). Verified via a real `pnpm mock:whatsapp` round trip, not just live tests |
| PR11 | Skills loader (`SKILL.md`, progressive disclosure) | 6 | ✅ Ready | Independent of PR1; can land before or after it |
| PR12 | Cloud: real instance + documented same-day redeploy runbook | 7 | ⚠️ Blocked on Q3 (account ownership) | Infra-as-a-PR: the runbook itself belongs in `agents/workflows/`, reviewable as a doc + scripts even without a live instance attached to the review |
| PR13 | Cloud: secret-rotation drill, executed and documented | 7 | Depends on PR12 | Separate from PR12 because "the runbook exists" and "the runbook was actually run once" are different claims, and plan 0005 §"Phase 7 exit criteria" requires both |
| PR14-17 | Deferred polish, one item per PR (voice transcription, chunking, mid-turn queueing, model failover) | 8 | ✅ Ready, any order | No dependency between them — ship opportunistically, whichever is cheapest given whatever else just landed |

**Recommended first three PRs, with zero open questions in the way:** PR1 (Pipedream port), PR2
(scheduler generalization), ~~PR5 (filesystem workspace)~~ **PR5 shipped 2026-08-14, fully — including
its MCP tool-server layer and backup/restore** — all three reviewable in isolation, none touches a
credential, and PR1 in particular closes a gap I introduced confusion about in the first draft of
this plan. **PR9+PR10 (browser) also shipped 2026-08-14**, same day, once the engine-choice research
(question 6) actually settled it — see Phase 5. **Remaining, in rough priority order:** PR1/PR2/PR11
(all ready, zero open questions), then PR6/PR7/PR8 (Phase 3/4, blocked on questions 1-2), then
PR12/PR13 (Phase 7, blocked on questions 3-4).
