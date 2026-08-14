# Integrations: a Shared Vocabulary

Every external app Anya touches — Notion, the Sheets directory, LinkedIn/X, WhatsApp itself — is
already the same *kind* of thing under this project's existing rules. This page doesn't add new
rules; it names the pieces in one place so a new integration's author reads one page instead of
piecing the model together from four. The mechanisms below are fully specified elsewhere — this
page points at them rather than restating them.

## Where the vocabulary comes from

Verified 2026-08-11 against [`elizaos/eliza`](https://github.com/elizaos/eliza) — a widely-used
agent framework whose plugin model splits an integration into Action / Provider / Evaluator /
Service. Two of those four names are adopted here because Anya had already independently designed
the thing they name, just without a name for it — see below. This is a vocabulary borrow, not a
dependency and not a framework adoption; nothing here changes existing code.

**What is deliberately not borrowed:**
- **Capability gating.** Eliza's own docs describe no role/permission system — `validate()` is
  ad hoc, per-action business logic, not a structural boundary. Anya's session-scoped
  `CapabilityKey` gating (`identity/capabilities.ts`, `identity/access.ts`,
  `permissions-and-intents.md`) is strictly stronger and is the actual security boundary. Nothing
  below changes it, extends it, or routes around it.
- **The `Plugin` bundle object.** Eliza bundles actions/providers/services into one exported
  object registered as a unit. That conflicts with `vendor-adapters.md` rule 6 (vendors selected
  in exactly one file — the composition root) and rule 1 (an `oxlint`-enforced import boundary per
  adapter directory). Ports stay separate, registered individually, exactly as today.

**Correction (2026-08-11), against this page's own first version:** the Action row and checklist
item 2 below originally said a live integration without a mature MCP server gets "a local tool
definition in `tools/`," implying rocky-proxy has a local, in-process tool-registration API
separate from MCP. It does not — verified directly against `@rocky-proxy/core`'s source
(`core/src/options.ts`, `core/src/tools.ts`): `SessionOptions.mcpServers` is the *only*
tool-exposure mechanism; `core/src/tools.ts` only normalises tool-use events after the fact, it
does not register anything. A "local tool" is a small in-process **stdio MCP server**, wired
through `mcpServers` exactly like an external one — there is no second, simpler path. Fixed below.

## The four pieces

| Name | What it means for Anya | Where it already lives |
|---|---|---|
| **Service** | A persistent, vendor-specific connection or client, constructed once at the composition root. | The existing port+adapter pattern — `WhatsAppTransport` (`vendor-adapters.md`), and Pipedream's own connect flow (`tools/pipedream/`, `tools/connections/`) for every third-party app since plan 0003. `Publisher`/`ListeningProvider` were the originally planned social-specific ports; removed 2026-08-14 in favour of the latter. No new code; this is just the name for what's already there. |
| **Action** (a.k.a. Tool) | A discrete, model-callable operation, visible in a session only if the resolved capability set covers it. | `src/tools/pipedream/` (built, plan 0003 — superseded the originally-built `src/tools/notion/`, ADR 0011) plus the self-authored servers (`tools/memory/`, `tools/archive/`, `tools/roles/`, `tools/connections/`, `tools/automations/`) — every Action is an `mcpServers` entry, external or a small in-process stdio/HTTP server; there is no separate local-tool API (`architecture.md`'s `tools/` row, `agent/capabilities.ts`'s `capabilities → { allowedTools, mcpServers }`). Capability gating via `allowedTools`/`disallowedTools` only works on the `claude`/`claude-cli` providers — Codex's session protocol has no per-session field for either, so it is not a supported provider for capability-gated sessions. |
| **Provider** | Contextual data injected *before* the model decides anything, without a tool call. | `agent/context.ts` (built, ADR 0011) — the sender's `directory_profiles` row injected as a delimited data block ahead of a turn. `memory.md`'s full recall path (provenance-tracked facts beyond that one row) is still a scoped-out gap for a later phase. |
| **Evaluator** | Post-turn analysis that decides what, if anything, gets written back. | `memory.md`'s **write path** — the post-turn Haiku classifier proposing candidate memories. Already designed under a different name. |

## Two mechanisms an integration can offer

Restated from `mcp.md` because it's the piece a new-integration author needs first: a source can
be synced, live, both, or neither.

1. **Synced (a Service, batch)** — a port+adapter pulls the vendor's data into Anya's own Postgres
   on a schedule a human controls, reviews, and applies (`ADR 0009`'s `DirectorySource` is the
   worked example). Survives the vendor being down; the data is only as fresh as the last sync.
2. **Live (an Action)** — an MCP server entry or a local tool, called mid-conversation, gated by
   the session's capability set. Fails per-call if the vendor is down; always current.

`directory_profiles` (ADR 0009) is a synced copy specifically because Google's Sheets MCP server
is still Developer Preview and OAuth-only (`mcp.md`) — not a general rule that directory-shaped
data must be synced. Notion is expected to end up with both: MCP for live task queries, and
potentially its own `DirectorySource`-shaped adapter if "later, Notion instead of Sheets" happens.

## A concrete gap this surfaced, now closed: a directory-lookup Provider

This page originally flagged a gap: "does Anya know who this person is" required the model to
explicitly call a lookup tool against `directory_profiles`, when a **Provider** — auto-injecting
the sender's row into context before the model responds — would make that automatic and closer to
the original ask behind ADR 0009 ("make it easy for Anya to know people").

**Built** (ADR 0011, `agent/context.ts`'s `assembleContext`): the sender's `directory_profiles`
row (name, domain, role, bio) is injected as a delimited context block ahead of their message,
every turn, with no tool call needed. Full memory recall (`memory.md`'s provenance-tracked facts,
not just this one directory row) is still a scoped-out gap for a later phase — see
`context.ts`'s own doc comment.

## Adding a new integration: the checklist

Unchanged from `mcp.md`, restated as one list:

1. Does it need a durable, synced copy? → a new port, following `vendor-adapters.md`'s checklist
   (new directory, adapter-owned zod schema, shared error taxonomy, contract test, composition-root
   registration, `oxlint` import boundary).
2. Does it need live, mid-conversation access? → an `mcpServers` entry — a mature external MCP
   server if one exists, otherwise a small in-process stdio MCP server wrapping the same client —
   gated by a `CapabilityKey` via `allowedTools`/`disallowedTools`. Only on `claude`/`claude-cli`
   sessions; never route a capability-gated integration through Codex.
3. Does looking someone or something up belong in context automatically, not behind a tool call? →
   a Provider (once the mechanism exists in `agent/`).
4. Does something said in conversation need to be captured as durable, provenance-tracked fact? →
   an Evaluator — already the shape of `memory.md`'s write path; a new integration rarely needs its
   own, since memory is the general mechanism.
