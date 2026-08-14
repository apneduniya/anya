# 0016. Pipedream as the single third-party integration broker

- **Status:** accepted
- **Date:** 2026-08-13

## Context

Anya reached exactly one third-party app — Notion — through a hand-built, per-vendor MCP server
(`tools/notion/`, ADR 0011), and the roadmap named ten or more apps still to come. Per-app means N
vendors, N auth flows, and N tool-name verification passes each, and that verification step is not
optional: two independent documentation-based research passes on the Notion package alone had
already produced wrong tool names before ADR 0011's own live check caught it.

Separately, `docs/decisions/0015`'s unified scope/grants model had just been built to answer "who
may see this row"; a parallel, unresolved question was "who may use this connected account, and for
what" — the same two-axis shape (ownership, and the scope a connection may serve), unless a second
vocabulary was invented to answer it.

**Composio was the first candidate, decided 2026-08-12, and rejected the next day.** Re-evaluated
against a harder, more specific requirement — a machine-readable read/write signal for each tool,
not a prompt string — it failed outright: its own documented mitigation for tool mutation risk is a
prompt, and *"a prompt is not a boundary"* was the reason given for rejecting it on that line alone,
regardless of anything else it offered.

**The premise that started this evaluation was itself wrong, and is worth recording so it isn't
re-derived:** OpenClaw, the product whose feature set motivated a broker in the first place, does
not use one. It runs a generic MCP client plus first-party plugins — the same per-integration shape
this codebase already had — and has no read/write mutation taxonomy of its own at all.

## Decision

**Pipedream MCP is the one broker every third-party app goes through**, replacing both the
hand-built Notion server and the rejected Composio evaluation. Verified directly against a real
account and a real connection (not asserted from Pipedream's own marketing): it is one hosted MCP
endpoint serving any app in its catalog with zero per-app integration code, the only broker
surveyed making an explicit non-retention claim, and the only one exposing real MCP
`ToolAnnotations` at all.

**ADR 0011 §3's three-layer capability model survives unchanged, and the app-slug design is why:**

| Layer | Before (per-vendor) | Under Pipedream |
|---|---|---|
| 1 — server omission | omit the Notion server entirely | omit the app slug entirely — absent, not merely disallowed |
| 2 — `permittedTools`/`preApprovedTools` | enumerated Notion tool names | a per-slug tool list, fetched live and cached; reads pre-approved, writes permitted-but-not-pre-approved |
| 3 — `PermissionHandler` | classify, gate writes | unchanged — still the actual boundary |

Because `x-pd-app-slug` is sent per-request, the tool list a session ever sees stays bounded to one
app at a time rather than becoming a single undifferentiated catalogue of every tool Pipedream
exposes across every app.

**Annotations are a pre-fill, never the authority — verified, not assumed.** MCP's own
specification requires clients to treat tool annotations as untrusted unless the server is trusted,
and measurement against the live Notion server showed why concretely: `readOnlyHint` agreed with a
hand review on all 12 tools where it was present, but was **absent on 12 of the 24 tools measured,
including two genuine reads** — under the spec's own stated default, those two reads would have
been gated as writes. The classifier therefore reads a cached annotation when present, falls
through to `"write"` when absent, and a hand-reviewed override table (`PIPEDREAM_TOOL_OVERRIDES`)
carries the exceptions actually reviewed — the override always wins over the cached annotation, and
a CI job (`scripts/check-pipedream-annotations.ts`) diffs the override table against a live
`tools/list` call so drift is caught automatically rather than at the next manual review.

**A connection's ownership and the scope it may serve are independent axes**, reusing 0015's own
vocabulary rather than inventing a second one: `pipedream_connections.usable_scope` is a
`ResourceScope`, resolved per tool with a three-step fallback (a per-tool override, else a
per-classification default, else the connection's owner alone). The room a connection happens to be
made in is never its scope — scope is stated explicitly at connect time and defaults to the
narrowest (owner-only); it is never inferred from the chat a request arrived in. `external_user_id`
(the header Pipedream itself sees) is derived from the connection's own row id, never a WhatsApp
JID — a JID is a phone number, and that header crosses to a third party.

**Anya may propose a scope and ask; she may never decide one.** The connector — the person who
authorized the connection — may be asked a clarifying question about who else should use it, since
they initiated the flow and nothing new is disclosed to them by asking. The stored scope, not
Anya's proposal, is what gets enforced, and it changes only on an explicit confirmed answer.

## Consequences

**Easier:** adding a new app is a config change (an app slug someone connects), not a new adapter,
new auth flow, or new tool-name research pass — verified live across five real apps and 93 tools in
the same pass that shipped this decision, with zero product defects found. `manage_connections`,
role/profile management, and standing automations (0017) all reuse this same connection and scope
model rather than inventing their own.

**Harder, and accepted knowingly, not hidden:**

- **A single point of failure, deliberately.** A Pipedream outage takes down every connected
  integration at once — the direct cost of consolidation. A per-app MCP server could still be
  mounted alongside for one specific app if that trade ever becomes unacceptable for it, since layer
  1 is per-slug already.
- **Vendor shutdown or token compromise is now one event with a very wide blast radius** — every
  connected app for the organization, at once, on either. Nothing in code mitigates a full vendor
  compromise; it is the trust being bought, stated here rather than left implicit.
- **Roughly half of a newly-connected app's tools will need an override on day one** — the
  measured annotation gap (12 of 24 Notion tools with no hint at all) is a real, recurring cost of
  onboarding a new app, not a one-time fix.
- **Pricing at real chapter volume was, at the time of this decision, unverified** — blocking
  nothing technical, but a real open item before committing to production traffic.
- **A capability-bearing connect URL is a standing hazard class.** It must never be posted into a
  group and never echoed back into recalled context — enforced today by sending it DM-only and
  never surfacing it through a tool's return value to the model, but every future tool that touches
  a connect flow inherits this constraint and has to re-observe it.

## Alternatives considered

**Composio** — the first candidate, rejected the day after being provisionally accepted, on the
single ground that its read/write mutation signal is a prompt string rather than something
machine-checkable. See "Context" above; not revisited, since the rejection reason is structural
(prompts are not boundaries) rather than a fixable implementation gap.

**A hand-built MCP server per app**, the pre-existing pattern (`tools/notion/`) — rejected for not
scaling past a small, fixed set of integrations, and for requiring a fresh tool-name verification
pass per vendor that had already produced wrong results twice on Notion alone.

**Trusting Pipedream's own MCP tool annotations as authoritative** — rejected per the measured gap
above; a hand-reviewed override table plus a live CI cross-check was built instead of trusting the
vendor's own hints at face value.

**An admin override letting an org lead manage or revoke someone else's Pipedream connection**
(`manage_connections`) — built the same day as parts of this decision, then reverted the next day
once the operator stated plainly that connections are self-service only, with no exception for org
or creator. See `tools/connections/server.ts`'s own header note.
