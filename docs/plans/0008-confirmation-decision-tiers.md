# Plan 0008 — Following OpenClaw on confirmation decisions

Asked directly, 2026-08-22: *"i want to follow openclaw on confirmation decisions."* Scoped down via
three options; the operator picked **"Add the auto-reviewer tier"** — keep the current broad set of
gated write tools, but insert a cheap-model reviewer before asking a human, auto-approving
confidently-low-risk actions.

Built the thing the operator asked for, then checked it against this codebase's own tool-by-tool
gating rationale and real production confirmation history before writing a line of code. It fails
that check, on evidence, not on taste — §2 below is why, §4 is what to build instead that actually
delivers "follow OpenClaw," and §5 is the one thing worth doing regardless of which tier ships.

**Read this first: the complaint that started this thread is already fixed, separately.** The
original report — "she confirms for everything too much... count is 4, 4, and then 2" — was about
the same action being re-asked on every repeat. That's `evaluate_js`'s real production history: 3
consumed, 1 expired, **zero declines ever**. Nothing there ever needed catching; it needed to stop
re-asking, and PR #66 (this same session, shipped before this plan was written) already closed
that — an identical repeat of an already-approved action now auto-allows with no re-ask, for every
write tool, with no exceptions and no tier system. §4 below is genuine, considered headroom for a
*different* problem (a novel action that's never been approved before), not a remedy for the
complaint that prompted this plan. Production data doesn't show that second problem occurring yet
either (§4.2's own numbers) — so §4 is worth having a design for, not worth rushing to ship.

## 1. What OpenClaw actually does (verified against primary sources, not recalled)

`github.com/openclaw/openclaw`, `docs.openclaw.ai`. `tools.exec.mode` has five values:

| Mode | Behaviour |
|---|---|
| `deny` | Shell tool never runs |
| `allowlist` | Deterministic pre-approval by command/argument shape, decided ahead of time, no LLM in the loop |
| `ask` | Every call asks a human |
| `auto` (OpenClaw's own recommended default) | A **second model instance** reviews a bounded packet (command, args, cwd, env, host, a parser-analysis of the command string) and may approve one low-risk execution; falls back to `ask` on anything ambiguous, risky, unparseable, timed out, or if the reviewer model is unavailable |
| `full` | Never asks |

`allow-always` persists a decision so an identical repeat never re-asks — the mechanism Anya
already shipped this session (`loadRecentResolvedConfirmations`/`recordAutoApprovedConfirmation` in
`src/agent/confirmation.ts` + `permissions.ts`, PR #66).

Approved runs bind canonical execution context (cwd, exact argv, env, executable path) — a mismatch
is rejected as a fresh attempt. Anya already replicates this too, via `inputsMatch`
(`src/agent/permissions.ts`).

**Critically, `auto` mode is scoped to exactly one domain: shell execution.** Every other OpenClaw
tool (messages, file writes, plugin calls) runs off a static allow/deny list decided ahead of
time, never a runtime LLM ask, unless a plugin explicitly adds its own confirmation via a
`before_tool_call` hook — which is opt-in and has no automatic "don't ask again" unless the plugin
itself implements it.

OpenClaw's browser tool (`src/browser/server-context.ts`) is a separate finding from the earlier
half of this session's work and not part of this plan's scope — see AGENTS.md's `context-registry.ts`
entry for that comparison; it doesn't bear on confirmation-decision policy.

## 2. Why "add an auto-reviewer tier" doesn't port to Anya's write surface

An auto-reviewer answering "is this shell command safe" works because every call in its domain is
the same *shape* of question, with a parseable object (a command string) to reason about. Anya's
write-classified tools are not one domain — they're eight self-authored servers plus a
vendor-broker fallback, each gated for a different, already-documented reason. Walking every one
of them (read directly from each tool-classification.ts, not recalled):

| Tool(s) | Why it's gated (source) | Auto-reviewable? |
|---|---|---|
| `forget` | "not because forgetting is dangerous... but because it's a real risk of a *different* kind: the model misreading an offhand 'forget it'... Requiring the model to state what it's about to forget and get an explicit yes catches exactly that misfire." (`tools/memory/tool-classification.ts`) | **No — circular.** The gate exists to catch the *model's own* intent-misreading. A second model judging the first model's intent-reading is the same fallible step, not an independent check. |
| `share` | "the one tool here that affects somebody other than the caller, and... the only one whose effect cannot be undone: revoking a grant stops future reads but cannot un-deliver what someone has already read." | **No.** Irreversible, affects a third party — exactly the profile this codebase already treats as never-soften-able (see `who_can_see`/`undo_last_change`'s own contrast in the same file). |
| `grant_role`/`revoke_role`/`add_or_update_member` | "there is no read tool in this server at all... every one of them is write-classified" (`tools/roles/tool-classification.ts`) | **No.** Real authority/identity changes; ADR 0008's whole capability model sits downstream of these being correct. |
| `connect_app`/`set_connection_scope`/`revoke_connection` | "a Pipedream connect link is capability-bearing... minting one is exactly the kind of action ADR 0011 §5's confirmation gate exists for" (`tools/connections/tool-classification.ts`) | **No.** Capability-bearing link; `revoke_connection` has no admin override at all by explicit operator decision (2026-08-14) — a stricter bar than "human required," not a softer one. |
| `create_automation`/`revoke_automation` | "the one and only confirmation point in this whole feature" — an approved automation then runs **forever, unattended, with no further confirmation** (`db/schema.ts`'s `automations` header). | **No, unconditionally.** This is the single highest-leverage confirmation in the codebase by its own design; auto-reviewing it away removes the only check the entire feature has. |
| `write_file` | "mutating and... gated behind the same confirmation flow every other write here goes through... Deliberately **no** content-based check of any kind." (`tools/workspace/tool-classification.ts`) | **No — real counter-evidence in production, see §2.1.** |
| `delete_file` | Same file, same gate | **No.** Irreversible within the tool itself. |
| `evaluate_js` | "Arbitrary JS is not 'one more browsing action'... it gets the strictest gate this codebase has, always, never softened by scope." (`tools/browser/tool-classification.ts`) | **No, explicitly.** This is the one tool in the whole catalog this codebase already declared permanently non-negotiable. |
| `Bash` | "Parsing arbitrary shell syntax to tell a safe read... from a destructive one reliably is its own hard, easy-to-get-subtly-wrong problem; failing every call closed to a confirmation is... applied to the one tool where 'unreviewed' is permanent by nature." (`identity/capabilities.ts`'s `use_shell` doc comment) | **No, explicitly — and this is OpenClaw's own domain.** See §2.2. |
| Pipedream tools falling back to `"write"` for lack of an annotation | ADR 0011 §4's fail-safe for an *unreviewed* tool name | **In principle yes — moot in practice, see §2.3.** |

Two rows carry a load-bearing conclusion on their own:

### 2.1 Real counter-evidence: `write_file` already caught a real mistake

Queried production `pending_confirmations` directly (not assumed):

```
id: d4fa3bea…  resolved_as: declined  2026-08-21T05:20:36Z → 05:25:23Z
  path: reports/browser-tab-closing-2026-08-21.md
  content: "# Report: Browser tab closing on thatsmeadarsh.com link-scrape task..."

id: 0eb9de8b…  resolved_as: consumed  2026-08-21T05:27:31Z → 05:28:38Z
  path: reports/browser-tab-closing-2026-08-21.md   (same path)
  content: "# Browser Tab-Closing Issue — Notes (2026-08-21)..."           (different content)
```

Five minutes of real consideration, a genuine "no, not that draft," then a materially rewritten
version approved two minutes later. Both drafts were superficially reasonable prose about a real
topic — nothing in the *content* signals which one the human actually wanted. An auto-reviewer
scoring risk (not correctness-of-intent) would very plausibly have approved the first draft and
silently written it, overriding a decision the human actually made. This is not a hypothetical
edge case; it is the single most relevant data point production has, and it argues directly against
`write_file` being a safe member of a reviewable set.

### 2.2 Bash and evaluate_js are OpenClaw's *entire* `auto`-mode domain

OpenClaw's auto-reviewer exists to do exactly one job: decide if a shell command is safe. Anya's
two closest analogues — `Bash` and `evaluate_js` — are the two tools this codebase has *already,
deliberately* declared permanently exempt from exactly that kind of judgment, for reasons
independent of this plan (parsing command/script safety reliably is "its own hard, easy-to-get-
subtly-wrong problem"). So an Anya auto-reviewer would apply everywhere **except** the one domain
OpenClaw's own reviewer targets, and nowhere it applies would it be doing what OpenClaw's reviewer
does. That is not adopting OpenClaw's `auto` mode — it is building a different feature under the
same name, with none of the domain narrowness that makes OpenClaw's version tractable and safe.

Reopening either exemption is possible in principle, but it is a decision this plan cannot make
silently — it would reverse an explicit, named design commitment (`identity/capabilities.ts`,
`tools/browser/tool-classification.ts`), not extend one.

### 2.3 The one place the reviewer's premise *does* hold — checked, and it's moot today

Pipedream tools default to `"write"` only when no annotation exists to classify them
(`tools/pipedream/tool-classification.ts`) — there, "write" is a fail-safe artifact of missing
data, not a considered risk judgment, which is the one case an LLM-assisted second look would be
answering a different, legitimate question ("what does this tool actually do") rather than
re-litigating a human-intent question a human already owns.

Checked production directly before recommending anything here (per platform-research §28's own
"Pipedream's broker measured 100% annotated across five apps/93 tools" finding):

```
select count(*) from pipedream_tool_cache;                                    -- 25
select count(*) from pipedream_tool_cache
  where read_only_hint is null and destructive_hint is null;                  -- 0
```

Zero cached tools are actually falling back to the fail-safe today. The mechanism already designed
for this (`PIPEDREAM_TOOL_OVERRIDES`, `scripts/check-pipedream-annotations.ts`) is sufficient and
currently has nothing to do — not a gap this plan needs to close.

## 3. Secondary finding: repeat-approval already collapses provenance

`recordAutoApprovedConfirmation` (shipped this session, PR #66) writes a repeat auto-approval with
`resolvedAs: "consumed"` — identical to a row a human actually approved by hand. AGENTS.md's own
narrative for `pending_confirmations` claims the table answers "on whose say-so" a write happened;
for these rows it currently can't. This is worth fixing regardless of which tier below ships — see
§5.

## 4. What to build instead — OpenClaw's `allowlist` tier

This is the tier that actually transfers: deterministic pre-approval by tool **and argument shape**,
decided ahead of time, no LLM anywhere in the trust path. It is auditable (a human can read the
allowlist and know exactly what it does), testable without a live model call, and composes cleanly
with the repeat-approval mechanism already shipped — repeat-approval covers "I approved this exact
thing before," allowlisting covers "this whole class of thing never needed asking in the first
place."

### 4.1 Shape

A per-organization, per-tool allowlist of argument predicates, checked in `permissions.ts`'s
`decide()` **before** the existing repeat-approval check (a narrower, faster, and more legible
first gate than scanning history):

```ts
// src/agent/write-allowlist.ts
export type AllowlistRule = {
  serverName: string;             // e.g. WORKSPACE_MCP_SERVER_NAME — not the qualified tool name
  toolName: string;               // bare tool name, matches classify*Tool's own naming
  matches: (input: unknown, ctx: { senderJid: string; chatId: string }) => boolean;
  reason: string;                 // shown in the audit row, e.g. "workspace path under checkpoints/"
};
```

Keyed on `(serverName, bareToolName)`, matching exactly how `decide()` already computes both values
for the `classify*Tool` dispatch a few lines above the insertion point — **not** a substring or
prefix match against the qualified name (`mcp__anya_workspace__write_file`). This is a real, already-
tripped mistake in this plan's own research: an early query against the literal string `"write_file"`
returned zero rows against production, which only turned out to matter for accuracy, not safety —
but a rule matcher making the same mistake would be a safety bug, either silently matching nothing
(safe but useless) or, if written as a loose substring check, matching a same-named tool on a
*different* server that was never intended to be covered. Reusing `serverName`/`bareToolName` as
already-computed local variables, rather than re-deriving anything from the raw tool-name string,
is what keeps this correct.

### 4.2 What actually qualifies — checked against §2's table, not assumed

Re-applying the same tool-by-tool discipline: an allowlist rule is only as safe as the *narrowness*
of its predicate, so this starts intentionally small and grows only from an operator decision, not
a default.

- **`write_file` under a caller-scoped, low-stakes path prefix** — e.g. `checkpoints/` or
  `scratch/`, paths the operator designates as disposable. Explicitly **not** a blanket allowlist
  for `write_file` — §2.1's `reports/` case is exactly the shape this must not cover.
- **`forget` — dropped, on re-examination.** An earlier draft of this plan proposed
  auto-allowing `forget` for a memory created earlier in the same conversation, reasoning that
  recency lowers the misfire risk. That doesn't hold up against §2's own row: the gate exists to
  catch the model misreading "forget it" as "erase that" rather than "never mind" — and someone
  saying "never mind" almost always means the thing they *just* said, thirty seconds ago, not
  something from last week. Recency narrows the *blast radius* of a wrong auto-allow (the stakes of
  losing a very recent, still-fresh memory are lower), but it does nothing to reduce the *rate* of
  the actual misfire this gate is for — if anything the two are correlated in the wrong direction.
  Reintroducing this would mean explicitly accepting a real misfire rate in exchange for shaving one
  round trip off a case with no evidence of ever occurring (§4.2's own production numbers below) —
  not a trade worth taking without it being named as exactly that.
- Nothing else from §2's table. `share`, roles, connections, automations, `delete_file`,
  `evaluate_js`, and `Bash` stay fully gated — the table's "no" column is a hold-the-line list, not
  a todo list.

That leaves exactly **one** candidate rule. Worth stating plainly: production has four `write_file`
confirmations total across eight days of real use, and the one real decline among them
(§2.1) would not be covered by a `checkpoints/`/`scratch/`-only prefix — so this rule is safe by
construction, but it is not answering any friction that has actually happened yet. §4 is headroom,
not a fix in search of a problem it's already solved.

### 4.3 Config

```
ANYA_WRITE_ALLOWLIST_ENABLED=false   # opt-in, matches ANYA_RELEVANCE_ENABLED/ANYA_CONTINUATION_ENABLED
```

Off by default: this is a new trust boundary even without an LLM in it, and every other
cost/social-control feature in this codebase (`relevance`, `continuation`, `alwaysExtract`) shipped
opt-in for the same reason — an operator turns it on once they've seen the specific friction it's
meant to solve, not by inherited default.

### 4.4 Scenario matrix

| # | Scenario | Handle |
|---|---|---|
| 1 | `write_file` to `checkpoints/notes.md` | allowlist matches → `"allow"`, no confirmation, audit row recorded |
| 2 | `write_file` to `reports/q3.md` (not under an allowed prefix) | falls through to the existing repeat-check, then the existing ask-a-human flow — unchanged |
| 3 | `ANYA_WRITE_ALLOWLIST_ENABLED=false` (default) | no allowlist check runs at all; every write behaves exactly as it does today |
| 4 | Allowlist rule's `matches()` throws | caught, logged, treated as no-match — fails to "ask a human," never to "allow" |
| 5 | A tool name with no rules defined (i.e. every tool except `write_file`, since §4.2 dropped `forget` and named nothing else) | no-match, falls through unchanged — adding this feature changes nothing for `forget`/`share`/roles/connections/automations/`delete_file`/`evaluate_js`/Bash, **verified by construction**: the rule set has exactly one entry (`(WORKSPACE_MCP_SERVER_NAME, "write_file")`), and lookup is keyed on `(serverName, bareToolName)` as computed by `decide()` itself (§4.1) rather than any string derived from the raw tool name — so no other server/tool pair can accidentally match |
| 6 | Two rules for the same tool, one matches and one doesn't | first match wins, short-circuit — order documented, not incidental |
| 7 | `write_file` path traversal attempt (`../../secrets`) inside an otherwise-allowed prefix | `workspace/paths.ts`'s existing real-path resolution runs *after* this check, unchanged — the allowlist only decides "ask or don't," never bypasses the workspace's own containment; a traversal attempt still resolves outside the workspace root and is rejected there regardless of this feature |
| 8 | Automation firing (`agent/automation-turn.ts`) | never consults this — automations run their own minimal, non-interactive session with no allowlist wiring, matching the existing "no memory `share` tool, no Pipedream tools" isolation |
| 9 | Dry run (`ANYA_DRY_RUN=true`) | **Verified, not left open**: `decide()`'s `dryRun` guard (line 370) runs *before* the open-approval/repeat-check block, so it already denies every write-classified call — including one the allowlist would otherwise auto-allow — with its existing message before the new check is ever reached. No ordering change needed. One real, minor gap: the generic `"would have attempted X, but writes are disabled"` message doesn't distinguish "this would have needed you" from "this would have auto-allowed" — worth a one-line improvement (thread the allowlist check ahead of the dry-run guard, purely to compute a richer message, still denying either way) but not a correctness issue, so left as a nice-to-have rather than a blocker |
| 10 | An org profile with no allowlist configured, feature flag on | empty rule set, no-match for everything, behaviourally identical to the flag being off — safe default |

### 4.5 Testing plan

- Unit tests for `write-allowlist.ts` in isolation: rule matching, short-circuit order, throw-safety.
- `permissions.live.test.ts` additions: a matched `write_file` call under an allowed prefix returns
  `"allow"` with no `pending_confirmations` row created except the audit row (§5); an unmatched one
  (a different path, or a different tool entirely) still creates a real pending confirmation exactly
  as today.
- A dry-run test covering scenario 9 explicitly, since it's the one place the ordering isn't
  obviously safe without checking.
- Regression assertion that `forget`/`share`/roles/connections/automations/`delete_file`/
  `evaluate_js`/Bash behavior is byte-for-byte unchanged with the flag on and an empty-for-them rule
  set — cheap insurance against a future rule accidentally added to the wrong tool.

## 5. Ship now, independent of §4: fix the provenance collapse

Unlike §4 — a design for friction that hasn't occurred in production yet — this is a real, live
defect in code that shipped this session. Nothing about it depends on whether §4 is ever built.

Add a distinct terminal value to `confirmationResolutionEnum` — `"auto_allowed"` — for both:
- an allowlist match (§4), and
- the repeat-approval mechanism already shipped (`recordAutoApprovedConfirmation`, currently minted
  as `"consumed"`, indistinguishable from a human's own yes).

Migration shape matches the existing `"mismatched"` addition (`drizzle/0028_great_newton_destine.sql`):
`ALTER TYPE "public"."confirmation_resolution" ADD VALUE 'auto_allowed';`. `resolveConfirmation`'s
existing guard (`resolvedAs === "consumed" || resolvedAs === "mismatched" ? ... : ...`) needs
`"auto_allowed"` added to the terminal-state branch, mirroring how `"mismatched"` was added.

This closes AGENTS.md's own audit-trail claim honestly: after this, "on whose say-so" a write
happened is answerable by reading `resolved_as` alone — `approved`/`consumed` means a human said
yes this time, `auto_allowed` means a standing rule or an identical past yes did, `mismatched`
means an approval existed but didn't match, `declined`/`expired` are self-explanatory.

## 6. What this plan explicitly does not build

- An LLM-backed auto-reviewer for any write-classified tool. §2 is the record of why, kept rather
  than silently dropped, so a future revisit starts from this evidence instead of re-deriving it.
- Any change to `Bash`'s or `evaluate_js`'s classification. Both stay unconditional `"write"`.
  Revisiting either needs its own explicit operator decision and probably its own ADR — not a
  side effect of this plan.
- Any change to `share`/roles/connections/automations' gating. All four stay exactly as gated as
  today.
- Widening the Pipedream override table. §2.3 found nothing to widen it for right now.

## 7. Open questions for the operator — resolved 2026-08-22, both shipped

1. **Ship §5 now?** Yes — shipped.
2. **Is §4 worth building at all right now?** Operator decision: build it now rather than wait —
   "except the scope capability and memory thing, we can ship rest," confirming §4.2's own carve-out
   (only `write_file`, never `share`/roles/connections) as the actual security boundary, not a
   detail to revisit later. Path prefix defaulted to `scratch/` (`ANYA_WRITE_ALLOWLIST_WORKSPACE_PREFIXES`,
   comma-separated, operator-changeable); rule set is global config, not per-organization data, for
   the same reason §7.3 originally gave (only one organization exists today).
3. **A fourth question, only surfaced by actually running `share`'s own end-to-end live test while
   implementing §4:** does "handled by human only" also mean PR #66's already-shipped
   auto-approve-an-identical-repeat should stop applying to `share`/roles/connections? Asked
   directly rather than assumed either way, since the test's own failure showed this is not
   hypothetical — a byte-identical third `share` call already auto-allows in the shipped code.
   **Answer: keep it as-is.** Every distinct share/role/connection action still needs a real human
   yes, in the DM or group it's asked in; an exact repeat of one already approved still skips
   re-asking, matching the operator's own original motivating case for that mechanism
   ("the browser stuff connecting with my Gmail"). This is the load-bearing distinction the whole
   plan turns on: "handled by human only" means no *novel* action is ever approved by anything other
   than a real human reply — never that a mechanism the operator explicitly asked for, twice, gets
   quietly narrowed by inference.

## 8. Shipped 2026-08-22

Both §5 and §4 landed together, plus one fix §5 made necessary. Everything below is live-tested,
not just typechecked — see the scenario table this PR's own description carries for the full matrix.

- **§5 — `confirmationResolutionEnum` gained `"auto_allowed"`** (migration
  `drizzle/0029_neat_tomorrow_man.sql`). `recordAutoApprovedConfirmation` now writes it instead of
  reusing `"consumed"`; `permissions.ts`'s repeat-check now treats `"consumed"` and `"auto_allowed"`
  as equally strong proof an action already ran, so a third, fourth, ... identical repeat keeps
  working off the second call's own audit row rather than silently breaking when the label changed.
- **§4 — `src/agent/write-allowlist.ts`**, one rule: `write_file` auto-allows under a configured
  path prefix (`scratch/` by default), and never when the call also targets a different (shared)
  workspace `scope` — a refinement this plan's original §4 didn't name, added during implementation
  once `write_file`'s optional `scope` argument was checked against the same "never widen to
  something more-than-one-person" reasoning `scope/grants.ts` already applies elsewhere. `forget`
  was dropped as a candidate before implementation (§4.2) — recency lowers blast radius, not misfire
  rate, and reinstating it would have meant accepting a real misfire risk for a case with zero
  production evidence of ever mattering.
- **A real, pre-existing gap found and fixed along the way, not introduced by this plan**:
  `share-confirmation.live.test.ts`'s "shares exactly once" test predated PR #66 entirely and was
  never updated for it — asserting a third identical `share` call is *denied*, which stopped being
  true the moment PR #66 shipped repeat-approval for every write tool, `share` included. Nobody
  caught it because PR #66's own verification never ran this specific file. Fixed two ways: the
  test's own assertion now matches the confirmed-correct, already-shipped behavior (§7 item 4) —
  third call allows, and the underlying effect stays idempotent (`insertGrant`'s guarded-conditional-
  insert reports `created: false`, grant count stays at 1) — and a second, independent bug the first
  fix attempt surfaced: the file's two tests shared one sender/chat identity and both called the
  permission check with a bare `input: {}`, so the *second* test's own first attempt started reading
  the *first* test's already-approved history as if it were its own — real cross-test contamination,
  invisible until repeat-approval gave old history something to match against. Fixed by threading
  the real `memoryId` through `shareRequest()` so each test's `inputSnapshot` is genuinely distinct,
  the same way two different real tool calls would differ by argument rather than by which test
  constructed them.

## 9. Adversarial review, same day, before this could be considered settled — two real gaps found

Requested explicitly after shipping: an end-to-end code review of everything in §8, by a fresh
subagent given the diff with no prior context, instructed to be skeptical rather than confirm the
design. It found two genuine, verified security gaps in the write-allowlist — both reachable with
no crafted input, just an ordinary group-chat interaction, and neither considered when §8 was
written. Both closed the same day, before either could ever have mattered in practice (the feature
ships **disabled by default**, so nothing in production was ever actually exposed).

- **Ambient-scope blindness (the more severe of the two).** `isWriteFileWithoutScope` only ever
  refused a match when the call's own `scope` *argument* was present — it never asked what an
  *omitted* one defaults to. `tools/workspace/server.ts`'s `write_file` defaults to the turn's
  ambient workspace (`workspace/scope.ts`'s `ambientWorkspaceScope`), which resolves to the group's
  own **shared** workspace for any turn that started in a group chat. So the ordinary, simplest form
  of the call — `write_file({path: "scratch/x.md", content})`, no `scope` argument, nothing
  adversarial — auto-allowed a write into a workspace every member of that group can read, directly
  contradicting this mechanism's own stated "your own disposable scratch space" framing. Fixed by
  threading the turn's ambient `ResourceScope` into `checkWriteAllowlist` (`turn.ts`'s
  `workspaceAmbientScope`, computed unconditionally and passed through `PermissionHandlerDeps` the
  same way `browserAmbientScope` already is for `classifyBrowserTool`'s analogous need) and
  requiring it to be `"private"` before any other check runs. A group turn now never matches this
  rule, full stop, regardless of the call's own arguments.
- **Un-canonicalized prefix matching.** `path.startsWith(prefix)` ran on the *raw*, unresolved
  string — `"scratch/../notes.md"` literally starts with `"scratch/"` as characters, so it matched,
  while actually resolving to a file *outside* `scratch/` (though still inside the scope's workspace
  root, so `workspace/paths.ts`'s own root-containment check — a different, wider boundary — would
  not have caught it either). §4.4 scenario 7's own claim that traversal was safely handled
  elsewhere was checking the wrong boundary. Fixed by normalizing the path
  (`path.posix.normalize`) and rejecting anything that still escapes upward after normalizing,
  before the prefix check ever runs.

A third, lower-severity finding — an operator-configured prefix without a trailing `/` (e.g.
`ANYA_WRITE_ALLOWLIST_WORKSPACE_PREFIXES=scratch`, a plausible typo) would also match an unrelated
file merely sharing the string, like `scratch-secrets.md` — was fixed defensively in two places:
`config/index.ts`'s own transform now appends a trailing `/` if missing, and `write-allowlist.ts`'s
`normalizePrefix` does the same independently, so the module's own contract doesn't silently depend
on every caller having gone through config.

The review also caught a test-honesty issue, not a functional bug: `share-confirmation.live.test.ts`
set `writeAllowlist: {enabled: true}` on its handler with a comment claiming this was "proof" `share`
is never a candidate — it structurally cannot be, since the rule set is keyed on
`(WORKSPACE_MCP_SERVER_NAME, "write_file")` and a `share` request fails that check regardless of the
flag's value. The test would have passed identically at the real default (`false`). Comment
corrected to state this honestly as defense-in-depth, not as the test's actual coverage of that
guarantee — `permissions.live.test.ts`'s dedicated "never auto-allows a memory tool" test is where
that boundary is actually exercised.

Also closed the same day: the unit-test coverage §4.5 promised but never shipped.
`src/agent/write-allowlist.test.ts` (new, 15 cases, no database) now covers both regressions above
directly, plus every other rule-matching edge case (server/tool keying, absolute paths, non-string
input, the trailing-slash defensive normalization) — `permissions.live.test.ts` also gained two new
live regression tests (group-ambient-scope, path-traversal) plus a positive nested-path test proving
the traversal fix isn't over-broad.

Verified after fixing: full unit suite (836/836, up from 821 — the new file), `permissions.live.test.ts`
(25/25, up from 22), `share-confirmation.live.test.ts` (2/2), `turn.live.test.ts` (12/12),
`scheduler/tick.live.test.ts` (5/5), `handle-message.live.test.ts` (32/33 — the one failure is the
same pre-existing, already-documented flaky test, confirmed unrelated). Typecheck, lint, and format
clean; production build succeeds.
