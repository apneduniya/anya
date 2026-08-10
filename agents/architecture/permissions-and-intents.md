# Permissions and Intents

Who may ask Anya for what. Not everyone in the chapter group can edit Notion or publish to the
chapter's social accounts.

## Three layers, and only two are security boundaries

| Layer | Job | Security boundary? |
|---|---|---|
| **Intent classification** | routing and cost control | **No** |
| **Role → capability** (`SessionOptions`) | what tools exist in the session | **Yes** |
| **`PermissionHandler`** | last-line veto on a tool call | **Yes** |

**Intent classification is not a security boundary.** A classifier can be talked out of its
classification; a tool that is absent from the session cannot be called. Anyone who treats the
classifier as the gate has built an authorisation system out of a suggestion. It earns its place for
two other reasons: it stops an expensive session from opening for a message that will be refused
anyway, and it produces a clear refusal message instead of a confusing tool failure.

## Roles

Resolved by `identity/` from WhatsApp group admin flags plus a local role table (a person can be
promoted without being a WhatsApp group admin).

| Role | Source |
|---|---|
| `organiser` | group admin/superadmin, or local role table |
| `core` | local role table |
| `member` | default for anyone in the group |
| `unknown` | not in the group (DM from a non-member) |

## Capability matrix

| Intent | `organiser` | `core` | `member` | `unknown` |
|---|---|---|---|---|
| `ask_status` — what's happening, who owns what | ✅ | ✅ | ✅ | ❌ |
| `ask_own_memory` — `/whatdoyouknow`, `/forget` | ✅ | ✅ | ✅ | ❌ |
| `ask_insight` — event analytics | ✅ | ✅ | summary only | ❌ |
| `notion_write` — create/edit tasks, assign owners | ✅ | ✅ | ❌ | ❌ |
| `publish_social` — post to LinkedIn / X / Instagram | ✅ | ❌ | ❌ | ❌ |
| `event_admin` — change dates, cancel, override rules | ✅ | ❌ | ❌ | ❌ |
| `memory_promote` — widen a memory's scope | ✅ | ❌ | ❌ | ❌ |

Two deliberate choices:

- **`publish_social` is organiser-only.** Publishing is irreversible and public. A wrong post on the
  chapter's LinkedIn cannot be quietly undone, and the write path is the half of the system designed
  to be reliable.
- **`member` gets `ask_insight` as summary only.** Aggregates yes; per-person breakdowns of named
  community members no (see [`memory.md`](memory.md) on profiling).

## How it is enforced

The matrix is a single exported constant. `agent/` reads it and builds `SessionOptions`:

```ts
CAPABILITIES[role] → { allowedTools, disallowedTools, mcpServers }
```

A `member` session simply **does not contain** the Notion write tool or the publish tool. There is
nothing to refuse because there is nothing to call. This is why the matrix must be one constant and
not scattered conditionals — the whole authorisation surface should be readable on one screen and
snapshot-testable.

`PermissionHandler` then backstops it: any tool call not explicitly permitted for the role is denied
even if it somehow appears. rocky-proxy's `PermissionRequest` carries **no requesting-human
identity**, so the handler is closed over the role at session construction time.

## Flow

1. Trigger gate: is Anya addressed? If not, stop.
2. `identity/` resolves sender → role.
3. Cheap intent classification (Haiku) → intent label.
4. **If `CAPABILITIES[role]` excludes the intent, refuse now** — in Anya's voice, naming what the
   person *can* do. No session is opened. This is the cost control.
5. Otherwise open the session scoped to that role.
6. Model runs against only the tools that role has.

## Refusals should be useful

A refusal names the capability and the route to it: *"Anya can't post that — only organisers can.
Ask one of them, or Anya can draft it for you."* Offering the adjacent permitted action turns a wall
into a handoff, which matters in a volunteer group where people will not read a permissions table.

## Escalation, deliberately absent

There is no in-chat "request approval" flow in v1. It sounds friendly and it is an
injection-shaped hole: any mechanism where a member's message can cause an organiser-level action to
execute is a privilege escalation path in a group anyone can be added to. Members ask organisers
directly, out of band. Revisit only with a signed, explicitly-confirmed approval step.

## Notion permissions are not a substitute

The Notion integration token has whatever access it was granted, regardless of who is asking — Notion
has no concept of the WhatsApp sender. **All per-person authorisation happens on our side, before the
tool exists in the session.** Grant the integration access to the chapter's task database only, so a
bug's blast radius is bounded to that database.
