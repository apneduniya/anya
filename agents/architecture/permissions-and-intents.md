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
| `ask_status` | What's happening, who owns what |
| `ask_own_memory` | `whatdoyouknow`, `forget` (model-callable tools, not slash commands) |
| `ask_insight_summary` | Event analytics, aggregates only |
| `ask_insight_full` | Event analytics, including per-person breakdowns |
| `notion_write` | Create/edit tasks, assign owners (via a Pipedream connection, plan 0003 — not a dedicated Notion module) |
| `publish_social` | Post to LinkedIn / X / Instagram |
| `event_admin` | Not an event-administration tool — none exists in this codebase. Its real, current effect: counts as "the organiser role" for `"organisers"`-scope memory/workspace visibility only. Does **not** widen chat-history/DM visibility (see `ask_chat_history` row — a bypass here existed once and was removed 2026-08-12; this row and `capabilities.ts`'s own comment both wrongly described it as current until a 2026-08-16 capability audit caught the mismatch) |
| `memory_promote` | Widen a memory's scope |
| `ask_rapport_memory` | Query a `rapport`-kind memory about someone *else* — never gates self-inspection |
| `manage_roles` | Grant or revoke an *existing* role tier (chat-driven, `tools/roles/`'s `grant_role`/`revoke_role`/`add_or_update_member`) — bounded by `role_tiers.rank`, never just this key alone. Does **not** cover creating or re-ranking a tier itself — that remains `pnpm seed:org`-only (a deliberate scope limit: minting a new capability set is riskier than assigning a reviewed one) |
| `ask_chat_history` | Search the raw chat/attachment archive (`tools/archive/`) — gates whether the tool exists at all (every seed profile so far grants it to everyone, a convention, not a code guarantee). The real protection is inside the query: a DM is visible **only to its own participant, no exception at all** — not even `event_admin` |

**2026-08-16 capability audit, verified against every real call site in the code, not assumed**: of the 12 keys above, 6 — `ask_status`, `ask_own_memory`, `ask_insight_summary`, `ask_insight_full`, `notion_write`, `publish_social` — are checked **nowhere in the running code** outside this catalog's own definition. They can be set in a seed profile and look like real permissions, but nothing anywhere consults them; task-app/social-app access is entirely determined by whichever Pipedream connection someone made (`tools/connections/`), unrelated to this catalog. Pending an ADR + removal decision — not yet acted on, flagged here so the table above isn't read as "all 12 do something."

**Which tier holds which key is organization data**, not code — `role_tiers.capabilities` (jsonb),
set by that organization's profile file and loaded by `pnpm seed:org`
(`src/identity/organizations/gdg.example.ts` is GDG's own choices, not a default Anya assumes for
anyone else). Two things this preserves from the original design, restated per-tier rather than
per-role-name:

- **`publish_social` should stay held by very few tiers.** Publishing is irreversible and public. A
  wrong post on the chapter's LinkedIn cannot be quietly undone, and the write path is the half of
  the system designed to be reliable.
- **A tier can hold `ask_insight_summary` without `ask_insight_full`.** Aggregates yes, per-person
  breakdowns of named community members no (see [`memory.md`](memory.md) on profiling) — this is a
  config choice per tier now, not a hardcoded `member` special case.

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

A session for someone without `notion_write` simply **does not contain** the Notion write tool.
There is nothing to refuse because there is nothing to call.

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
organization up is never locked out of the system they're setting up (`identity/access.ts`).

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
