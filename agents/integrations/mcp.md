# MCP: Live Tool Access vs. Batch Sync

Two genuinely different problems get conflated if this isn't kept explicit: **giving Anya live,
conversational access to an external app** (Notion, a connected LinkedIn account, …) versus
**pulling that app's data into Anya's own database on a schedule you control.** This project
originally needed both; only the live half is actually built and live today.

## The distinction

| | Batch sync (ADR 0009, **removed 2026-08-13**) | Live MCP tool access (built: `agent/` + `tools/pipedream/`, plan 0003 — superseded the originally-built `tools/notion/`, ADR 0011) |
|---|---|---|
| When it runs | A human ran it, reviewed a diff, applied it | During a live conversation, the model decides to call a tool |
| Where the data ends up | Anya's own Postgres (`directory_profiles`, etc.) | Nowhere — read fresh each time, or a live write |
| Failure mode if the source is down | Anya still works, using the last sync | That specific tool call fails mid-conversation |
| Right for | "Keep Anya's model of who's who up to date" | "What does this Notion task currently say?" |

Batch sync's one build-out (`directory/`'s Google Sheets pipeline) was removed entirely when
membership/role management became chat-driven (`tools/roles/`, plan 0003) — `directory_profiles`
is now operator-managed data, not a synced desired state, so this row is historical, not current.
The distinction itself still matters if a batch-sync need ever comes back: routing a scheduled,
multi-table reconciliation job through a live tool-call protocol, or giving the model direct write
access to an external data source without a review step, are both the wrong tool for the job.

## Notion: superseded by Pipedream, 2026-08-13

This section originally recommended pointing `rocky-proxy`'s `mcpServers` directly at Notion's own
official remote MCP server (`https://mcp.notion.com/mcp`) once `agent/` landed, with
`config.notion.token`/`tasksDbId`/`eventOpsDbId` backing it. That's what got built first (ADR
0011) — and then replaced (plan 0003): Notion now goes through the same generic Pipedream
connection (`tools/pipedream/`) every other third-party app does, not a hand-registered
Notion-specific MCP server. `config.notion.*` no longer exists (removed 2026-08-14, alongside the
rest of the dead config left over from that migration). The reasoning below about live vs. batch
access is unaffected by which vendor serves the live half.

## Google Sheets: not yet, and here's why

**Verified**: Google does have an official Sheets MCP server
(`developers.google.com/workspace/sheets/api/guides/configure-mcp-server`,
`https://sheetsmcp.googleapis.com/mcp/v1`) — but it is:

- In the **Developer Preview Program**, not GA.
- **OAuth 2.0**, requiring an OAuth client ID/secret and consent — the same reason OAuth was
  rejected for the batch sync in ADR 0009.
- Explicitly designed to be used **through an interactive MCP host** — Google's own docs name
  Google Antigravity or Claude Enterprise/Pro/Max/Team as the host, i.e. a human's live session,
  not a headless backend.

None of that fits "Anya calls this tool mid-conversation" any better than it fit the batch script
— if anything it's a worse fit, since a live tool call from an unattended agent session has the
same headless-auth problem the sync script already solved with a service account. **Revisit once
it reaches GA** and confirm whether service-account auth is supported by then. Until it is, if
live (not pre-synced) Sheets access is ever genuinely needed: `src/directory/google-sheets/` (the
service-account client this paragraph originally pointed at) no longer exists — `directory/` was
removed entirely in plan 0003. Reaching for Google Sheets live today most likely means a Pipedream
connection to it (`tools/pipedream/`, plan 0003's generic broker, verify it actually supports
service-account auth for this app before assuming so) rather than a bespoke local MCP server.

## What this means for `directory_profiles`

Because Google Sheets has no mature live-MCP story yet, and because per-message live spreadsheet
reads would be slower and costlier than a DB read for no benefit, **`directory_profiles` is the
right place for Anya to actually look someone up during a conversation** — it's already normalized,
already fast, and already survives the source being unavailable. Live Sheets access, if it's ever
built, is for the sync script's own freshness, not for the live agent loop to reach past the
synced copy.

## Adding a new app or context source later

Two independent questions, and the answer to each may differ per source:

1. **Should Anya have a durable, synced copy of this data?** → a new `DirectorySource`-shaped (or
   analogous) adapter, following `agents/conventions/vendor-adapters.md`'s pattern: one port, a
   new directory per adapter, no vendor type crossing the module boundary, a fake for tests.
2. **Should Anya be able to call out to it live, mid-conversation?** → an entry in
   `SessionOptions.mcpServers` — either a mature external MCP server if one exists for that app,
   or (**verified against rocky-proxy's actual source**: there is no separate local-tool-
   registration API — `@rocky-proxy/core`'s `mcpServers` is the only tool-exposure mechanism) a
   small in-process stdio MCP server wrapping the same read-only or write client, registered the
   same way as any external one. Either way it is gated by the capability system
   (`identity/access.ts`, via `allowedTools`/`disallowedTools`) exactly like every other tool —
   **on the `claude`/`claude-cli` providers only**; Codex's session protocol has no per-session
   `mcpServers`/`allowedTools`/`disallowedTools` field at all, so capability-gating silently does
   nothing there. Anya pins to `claude`/`claude-cli`; Codex is not a supported provider for
   capability-gated sessions.

A source can have either, both, or neither — Notion will likely end up with both (MCP for live
task queries, and potentially its own `DirectorySource` adapter once "later if we have Notion
instead of Google Sheets" actually happens).
