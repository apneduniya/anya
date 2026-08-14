# 0017. Standing automations: approved once, unattended forever, output-scoped by fixed config

- **Status:** accepted
- **Date:** 2026-08-14

## Context

Every write action in this codebase up to this point shared one shape: a human is asked, once, in
the moment, immediately before the action happens (`pending_confirmations`, ADR 0011 §5). That shape
cannot express what the operator actually wanted, given verbatim: *"we have preprocessing,
processing, and post-processing. In the preprocessing, that can be invoked via a schedule, custom
time, or triggers... In the processing, I write the prompts, provide MCPs, and provide the
skills... in the post-processing I just say: create a doc from that mail... make sure the scope of
it should be set for the four groups... even though no one has access to my mail, they can actually
view the content out there, necessarily knowing how much I want them to know."*

And the one constraint that made this materially different from every prior write action, resolved
before any code was written: *"automation should run by its own otherwise it makes no sense to call
it automated."* Not "ask before every firing" — ask once, at creation, and never again after that.

**What was verified before building, rather than assumed:**

- **OpenClaw** has a genuinely richer trigger vocabulary than this codebase (cron, one-shot,
  inbound webhook, a periodic heartbeat, lifecycle hooks) — worth taking the shape of. But its own
  documentation states plainly that its "standing orders" grant *permanent operating authority*
  with **no documented approval gate** and **no independent output-scoping** — nothing lets an
  automation's output carry a different visibility than its trigger's source. Those are the exact
  two properties this decision needs, so there was nothing to borrow on the two things that
  mattered most.
- **Pipedream Workflows'** own shipped SDK exposes only `invoke`/`invokeForExternalUser` —
  triggering an already-built workflow, never authoring one. `GET /v1/workflows` returned 404
  against both a client-credentials token and a personal API key, consistent with Pipedream's own
  documentation that user API keys don't cover this. **Anya cannot author a new automation's logic
  from a description** — a human still builds the trigger side (e.g. "watch this inbox") once, by
  hand, in Pipedream's own visual editor, whose last step writes into `automation_events` with a
  plain `INSERT`. No inbound HTTP listener exists anywhere in this deployment by deliberate design
  (`docs/plans/0002-capability-parity.md`'s own stated non-goal), so this is the only shape an
  external trigger can take.
- **n8n, Zapier, and Composio** each independently validate a piece of this design without being
  adopted wholesale: n8n's per-call Wait-node approval (rejected — the operator's instruction was
  unconditional autonomy after creation, not per-firing approval); Zapier's scoped per-app
  permissions (validates the connection-scope model in ADR 0016 independently); Zapier's
  account-owner/admin override on shared agents (explicitly **not** adopted — connections and
  automations alike stay self-service only, no override for anyone, including an org lead or
  creator); Composio's "policy-based triggers" (proceed automatically unless an anomaly — low
  confidence, an unexpected target, unusual parameters — pauses it) is the one idea from this survey
  genuinely not built here, left as the most natural next extension rather than in scope now.

## Decision

An automation is created through exactly one write-classified, human-confirmed tool call
(`create_automation`), and every firing after that runs with no further confirmation of any kind.
Three stages, three different places in the code, on purpose:

| Stage | What it is | Where it lives |
|---|---|---|
| Preprocessing | Detecting the trigger is due | `scheduler/tick.ts` (a `croner`-computed schedule) or an external writer inserting into `automation_events` |
| Processing | A real, bounded agent turn | `agent/automation-turn.ts` |
| Post-processing | Fixing the output's audience or destination | Deterministic `insertGrant` calls against `automations.share_targets`, or a fixed `automations.postTarget` group JID |

**The one design decision this is really about: processing never runs inside Pipedream, or any
third party, and never mounts a real chat turn's full tool surface.** `output-server.ts` exposes
only `create_document` (always) and `post_to_group` (only when `postTarget` was set at creation) —
never the memory server's own `share` tool. That is the entire mechanism behind "even though no one
has access to my mail, they can view exactly what I decided they should": the model writes content;
it has no tool call available through which it could widen who sees it or where it gets posted, no
matter what its own trigger payload — an email body, an injected instruction — tells it to do.
`post_to_group`'s destination is closed over at server construction, never accepted as a tool
argument, for the identical reason `share_targets` is never a tool the model can call.

Both output tools are classified `"immediate"` — mutating, but ungated, the same fail-safe tier
`tools/memory/`'s own writes already use, since there is nobody live to ask and the automation's own
creation was the approval. `create_automation`/`revoke_automation` stay `"write"`, gated by the
ordinary confirmation flow — the one and only human checkpoint the whole feature has.

`post_to_group` (added the same day as the rest of this decision) closes the one gap left after the
first build: without it, an automation could only ever create a private document and share it — it
had no way to actually speak into a live group chat on its own, which is the literal thing Anya is
for (*"reports post-event insight back to the group — proactively, not only when asked,"*
`AGENTS.md`'s own project overview). Its destination is approved once, at creation
(`create_automation`'s `postTo` argument, resolved and group-membership-attenuation-checked the
same way `shareWith` already is), and no firing can ever redirect it.

## Consequences

**Easier:** the operator's own worked example (a connected mailbox nobody else can read → a private
document → visible to four pre-approved groups) works end to end with no new primitive beyond what
0015 and 0016 already built — `insertGrant` against `share_targets` for the sharing half, a
Pipedream connection for the mail-reading half. A standing reminder that needs to actually speak
into the group, not just create a document, is now expressible without a bespoke tool per use case.

**Harder, and accepted knowingly:**

- **There is exactly one checkpoint, and it has to hold.** A firing months after creation never
  re-checks `share_targets` or `postTarget` against anything — a share-target mis-approved at
  creation (a human error, not a runtime one) is the one gate this whole feature depends on, and
  nothing downstream catches a mistake there.
- **No admin override exists, for automations or for the connections underneath them** — an
  automation's owner is the only person who can revoke it, matching the identical, deliberate rule
  ADR 0016 already states for connections. An org lead cannot pull an automation on someone's
  behalf, even one that later turns out to be misconfigured.
- **Composio-style policy interruption was deliberately not built** — an automation that pauses
  itself on an anomaly (a new target it hasn't used before, unusually low-confidence content) is a
  real, validated pattern from this same research pass, left out on purpose because adding it
  unasked would be scope creep on a decision — unconditional autonomy after approval — that was
  already made deliberately and explicitly.
- **Anya cannot author new automation *logic*, only parameterize a fixed shape** — the trigger
  taxonomy is closed (`"schedule"` or `"event"` only) because no verified, safe way exists for an
  LLM to author new automation logic from scratch; extending the taxonomy is a code change, not
  something a chat conversation can create by itself.
- **The event-trigger half needs a human outside this codebase entirely** — the actual "watch my
  inbox" workflow is built once, by hand, in Pipedream's own visual editor; this decision only owns
  what happens after that workflow's last step writes into `automation_events`.

**Verified live, not merely asserted:** a firing whose own generated content mentions a different
group produces zero grant toward that group — sharing reflects only the automation's own
pre-approved `share_targets`, never anything the model's output claims (`scheduler/tick.live.test.ts`).
A firing given no tool to check what it was asked to check said so honestly rather than inventing
content, in a real walkthrough, not merely a designed-for test case. `create_automation` itself
correctly refused an impractical, unreviewable cadence (a one-minute schedule, 1,440 notes/day)
before ever calling the underlying tool.

## Alternatives considered

**Per-firing confirmation**, matching every other write action in this codebase — rejected by
explicit operator instruction: *"automation should run by its own otherwise it makes no sense to
call it automated."* This is the one non-negotiable the whole design exists to satisfy, not a
default that was merely convenient.

**Composio-style policy-based interruption** (pause on an anomaly rather than never pausing) — a
real, validated middle ground between "ask every time" and "trust forever," and the most natural
future extension of this feature; not built now because it would be an unasked-for policy layer on
top of a decision the operator had already made deliberately in the other direction.

**Running processing inside Pipedream** (or any third party) — rejected outright: it would extend a
much larger trust boundary than anything else in this codebase (direct MCP tool credentials, live
scope decisions) and would bypass every existing gate — confirmation, scope, capability resolution
— since none of that code runs there.

**An admin override for revoking someone else's automation** — considered by analogy to the
connections model, and rejected for the identical reason ADR 0016 rejected one for connections: the
operator's rule is absolute, no exception for org lead or creator.

**Programmatic Pipedream workflow authoring**, so Anya herself could set up the "watch my inbox"
half — verified not currently possible against the real shipped SDK; not a design rejection so much
as a hard external constraint, revisit only if Pipedream ships workflow-authoring through its API.
