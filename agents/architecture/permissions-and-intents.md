# Permissions and Intents

Who may ask Anya for what. Not everyone in the chapter group can edit Notion or publish to the
chapter's social accounts.

> Superseded by ADR 0008 since this page was first written: there is no fixed `organiser`/`core`/
> `member` role anymore, and no `CAPABILITIES[role]` constant. Tier *names* are fully custom per
> organization; what replaces name-matching is below.

## Three layers, and only two are security boundaries

| Layer | Job | Security boundary? |
|---|---|---|
| **Intent classification** | routing and cost control | **No** |
| **Access resolution** (`identity/access.ts`) | what capabilities exist for this session | **Yes** |
| **`PermissionHandler`** | last-line veto on a tool call | **Yes** |

**Intent classification is not a security boundary.** A classifier can be talked out of its
classification; a tool that is absent from the session cannot be called. Anyone who treats the
classifier as the gate has built an authorisation system out of a suggestion. It earns its place for
two other reasons: it stops an expensive session from opening for a message that will be refused
anyway, and it produces a clear refusal message instead of a confusing tool failure.

## Capabilities, not roles (ADR 0008)

Fully custom role-tier names per organization (`role_tiers.slug`, e.g. GDG's `top_lead`/
`domain_lead`/`core`/`member` — one organization's choice, not a fixed set) mean a tier's *name*
carries no fixed meaning across organizations. What Anya can actually do is a fixed, code-owned
catalog instead — `src/identity/capabilities.ts`'s `CapabilityKey`:

| Key | What it gates |
|---|---|
| `organiser_scope` | Counts as "the organiser role" for `"organisers"`-scope memory/workspace visibility only. Named `event_admin` until 2026-08-18 (ADR 0019) — that name promised an event-administration tool (change dates, cancel, override a proactive rule) that has never existed in this codebase; renamed to describe its one real effect instead. Does **not** widen chat-history/DM visibility (see `ask_chat_history` row — a bypass here existed once and was removed 2026-08-12) |
| `memory_promote` | Widen a memory's scope |
| `ask_rapport_memory` | Query a `rapport`-kind memory about someone *else* — never gates self-inspection |
| `manage_roles` | Grant or revoke an *existing* role tier (chat-driven, `tools/roles/`'s `grant_role`/`revoke_role`/`add_or_update_member`) — bounded by `role_tiers.rank`, never just this key alone. Does **not** cover creating or re-ranking a tier itself — that remains `pnpm seed:org`-only (a deliberate scope limit: minting a new capability set is riskier than assigning a reviewed one) |
| `ask_chat_history` | Search the raw chat/attachment archive — gates `tools/recall/`'s chat-history fan-out specifically (`recall` itself is universal; this key only decides whether its archive branch runs, since 2026-08-21's consolidation moved the old, fully-gated `search_chat_history` tool into it), every seed profile so far grants it to everyone, a convention, not a code guarantee. The real protection is inside the query: a DM is visible **only to its own participant, no exception at all** — not even `organiser_scope` |
| `use_shell` | Run a real shell command via Claude Code's native `Bash` tool, sandboxed (plan 0005 Phase 4) — the single highest-risk key in the catalog, confirmation-gated unconditionally, never universally granted |

**ADR 0019 (2026-08-18)**: this catalog held 12 keys until a 2026-08-16 capability audit — verified
against every real call site in the code, not assumed — found 6 checked **nowhere in the running
code** outside their own definitions: `ask_status`, `ask_own_memory`, `ask_insight_summary`,
`ask_insight_full`, `notion_write`, `publish_social`. They could be set in a seed profile and looked
like real permissions, but nothing anywhere consulted them; task-app/social-app access is entirely
determined by whichever Pipedream connection someone made (`tools/connections/`), unrelated to this
catalog. All six were removed outright rather than kept as aspirational — see the ADR for the full
audit and the case against keeping any of them. The table above is the current, 6-key catalog; it no
longer lists the six removed keys at all.

**Which tier holds which key is organization data**, not code — `role_tiers.capabilities` (jsonb),
set by that organization's profile file and loaded by `pnpm seed:org`
(`src/identity/organizations/gdg.example.ts` is GDG's own choices, not a default Anya assumes for
anyone else).

This section used to preserve two design principles from before ADR 0016/plan 0003, stated as
per-tier `publish_social`/`ask_insight_summary` capability rules — both now moot, for different
reasons, and removed by ADR 0019 along with the keys themselves:

- **"Publishing should stay tightly held" still holds, but the mechanism moved.** Posting to a
  social platform today goes through a real Pipedream connection (`tools/connections/`,
  `tools/pipedream/`), not a per-person capability key — `tools/pipedream/tool-classification.ts`
  fails every unclassified tool closed to `"write"` (ADR 0011 §4's fail-safe), so a publish call is
  confirmation-gated by default regardless of who holds it. There is no longer a `publish_social`
  row to restrict per tier.
- **"Aggregates without per-person breakdowns" no longer applies.** `ask_insight_summary`/
  `ask_insight_full` named the `insights/` feature, which was removed entirely on 2026-08-14
  (never wired to a writer) — there is no event-analytics tool left for either key to have gated.

## Domain scoping

A grant (`role_grants`) is either org-wide (`domainId: null` — a top lead, or the implicit default
for anyone with no grants at all) or scoped to one domain. **This is what makes a cross-domain
helper free rather than a special case**: a Web3 lead who also has design expertise is simply a
second grant row, `domainId: design`, alongside their primary Web3 grant — nothing distinguishes
"primary" from "extra" access, because that distinction was never load-bearing.

Resolution (`identity/capabilities.ts`'s `resolveCapabilities`): asking with no domain in play
counts only org-wide grants; asking about a specific domain counts org-wide grants **and** grants
scoped to that domain. A Web3-only grant never leaks into a Design-tagged action.

## How it is enforced

`identity/access.ts`'s `resolveAccess` returns a capability *set*, not a role. `agent/capabilities.ts`
reads it to build `SessionOptions` (ADR 0011 §3):

```ts
capabilities → { allowedTools, disallowedTools, mcpServers }
```

A session for someone without `use_shell` simply **does not contain** the `Bash` tool. There is
nothing to refuse because there is nothing to call.

`PermissionHandler` then backstops it: any tool call not covered by the resolved capability set is
denied even if it somehow appears. rocky-proxy's `PermissionRequest` carries **no requesting-human
identity**, so the handler is closed over the resolved set at session construction time.

## Flow

1. Trigger gate: is Anya addressed? If not, stop.
2. `identity/`'s `getOrganization` + `resolveAccess` resolve a capability set for the sender (and,
   if the triggering action names one, a domain).
3. Cheap intent classification (Haiku) → intent label.
4. **If the resolved set excludes the intent's capability key, refuse now** — in Anya's voice,
   naming what the person *can* do. No session is opened. This is the cost control.
5. Otherwise open the session scoped to that capability set.
6. Model runs against only the tools that set covers.

The pre-configured organiser DM (`ANYA_ORGANISER_DM_JID`) bypasses this entirely — every capability
key, unconditionally, from config rather than the grants table, so the person setting an
organization up is never locked out of the system they're setting up (`identity/access.ts`). Any
configured creator JID (`ANYA_CREATOR_JIDS`, ADR 0018) gets the identical bypass, plus one thing the
organiser DM does not: immunity from `tools/roles/server.ts`'s own capability/rank re-derivation, the
concrete mechanism that lets a creator grant the very first role tier through chat in a fresh
organization — something the organiser DM, holding no `role_grants` row of its own, structurally
cannot do.

## Refusals should be useful

A refusal names the capability and the route to it: *"Anya can't post that — ask an organiser, or
Anya can draft it for you."* Offering the adjacent permitted action turns a wall into a handoff,
which matters in a volunteer group where people will not read a permissions table.

## Escalation: a single confirmation round-trip, built for Notion writes (ADR 0011)

This page originally said there was no in-chat "request approval" flow, reasoning that any
mechanism where a member's message can cause a highly-privileged action to execute is a privilege
escalation path in a group anyone can be added to, and that a revisit would need "a single
confirmation round-trip with the same person: Anya states the change back in full ... and only
applies it on an explicit yes." That mechanism is now built — `pending_confirmations` +
`agent/permissions.ts`/`agent/confirmation.ts` (ADR 0011 §5) — because the user chose to enable
Notion task writes via chat immediately rather than deferring them, which needed exactly this
before it could ship safely.

How it holds the line the original reasoning cared about: a write-classified tool call is **always
denied on first attempt**, with the model instructed to state the action in full and ask before
doing anything else. Only an explicit, freshly-classified "yes" to that exact stated action — not a
vague or ambiguous reply, not a stale one past a 10-minute window, not a "yes" meant for a
different action — unlocks one retried call, consumed on use. No separate approver, no
out-of-band channel, no escalation path that a member's message alone can complete without a human
confirming the specific thing that was named to them.

**Chat-driven role granting is now built** (plan 0001 §6b, `tools/roles/server.ts`'s
`grant_role`/`revoke_role`/`add_or_update_member`) and reuses this exact confirmation mechanism
rather than inventing its own: a promotion/demotion is a write-classified tool call, gated by
`pending_confirmations` the same way a Notion write is. What it adds on top: `loadBestRankForDomain`/
`canAssignRank` enforce the Discord-copied rule (strictly below, never equal) directly against
`role_tiers.rank`, and authority is re-resolved against the action's own *named target*, never the
ambient chat domain — the same distinction §"Domain scoping" above draws for capability resolution
in general.

## Notion permissions are not a substitute

The Notion integration token has whatever access it was granted, regardless of who is asking — Notion
has no concept of the WhatsApp sender. **All per-person authorisation happens on our side, before the
tool exists in the session.** Grant the integration access to the chapter's task database only, so a
bug's blast radius is bounded to that database.
