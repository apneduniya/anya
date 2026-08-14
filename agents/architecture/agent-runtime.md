# Agent Runtime: From a Triggered Message to a Model Turn

How `src/index.ts`'s trigger gate + `identity/access.ts`'s resolved capability set becomes a real
rocky-proxy session, and how a write-classified tool call earns the right to actually run. Design
rationale, alternatives, and the full best-to-worst case list: `docs/decisions/0011-agent-runtime-and-notion-mcp.md`.
Rocky-proxy's real API surface (verified against source, not assumed): `docs/decisions/0010-vendoring-rocky-proxy.md`.

## Pipeline

```
transport.onMessage()                 src/index.ts — already built (phases 2-3)
        │
isTriggered(message)?                 trigger gate — not a security boundary, cost control only
        │
resolveAccess(db, ctx)                identity/access.ts — the capability set, the real boundary
        │
        ▼
src/agent/turn.ts: runTurn()          ONE fresh rocky-proxy session, never resumed (ADR 0011 §1)
        │
        ├─ persona/index.ts           systemPrompt: character file + style surface for "chat"
        ├─ context.ts                 memory recall (memory.md) + directory_profiles lookup,
        │                             injected as a delimited data block, not a tool call
        ├─ capabilities.ts            resolved CapabilityKey set → { mcpServers, allowedTools }
        │                             (@rocky-proxy/sdk types used directly, unrestricted — it IS
        │                             the abstraction, vendor-adapters.md's "Do NOT wrap
        │                             @rocky-proxy/sdk"; rule 1's one-file-per-vendor boundary
        │                             applies to raw vendor SDKs like @notionhq/notion-mcp-server
        │                             and @modelcontextprotocol/sdk, not to rocky-proxy itself)
        └─ permissions.ts             PermissionHandler: allowedTools backstop +
                                      write-classification confirmation gate (ADR 0011 §5)
        │
        ▼
AgentSession.events                   text_delta → transport.send(); tool_call/tool_result → logged
        │
        ▼
session.close()                       every turn, whether it succeeded, errored, or was aborted
```

## Module layout

```
src/agent/
  types.ts                 # AgentTurnInput/Result, the port this module presents to src/index.ts
  turn.ts                  # runTurn() — the orchestration function; owns session lifecycle
  context.ts               # assembleContext() — memory recall + directory profile, pure given deps
  capabilities.ts           # CapabilityKey set -> { mcpServers, allowedTools } — pure
  confirmation.ts           # pending_confirmations read/write + the cheap-model classifier call
  persona/
    schema.ts               # zod character-file schema (agents/product/persona.md)
    anya.character.json     # the one real character file, validated at load
    index.ts                # loadPersona() + buildSystemPrompt(persona, surface) — resolves the
                             #   character file with an import.meta.url-relative path, which is
                             #   why tsup.config.ts has an onSuccess hook copying it next to
                             #   dist/index.js: correct with tsx running from source (pnpm dev),
                             #   but tsup bundles everything into one file, so the built runtime
                             #   needs its own copy alongside it (verified: pnpm build without
                             #   that hook leaves dist/anya.character.json missing entirely).
  rocky/
    index.ts                # createRockySession(options, handlers) — constructs RockyProxy with
                             #   [ClaudeCliProvider, ClaudeProvider], never CodexProvider (ADR 0010).
                             #   @rocky-proxy/sdk types are used directly wherever needed in agent/
                             #   (capabilities.ts, turn.ts, ...) — it is the abstraction, not a raw
                             #   vendor SDK, so vendor-adapters.md's one-file-per-vendor rule
                             #   doesn't apply to it (see "Do NOT wrap @rocky-proxy/sdk").
  fake/
    index.ts                # createFakeRockySession() — in-memory AgentSession-shaped test double

src/tools/pipedream/        # plan 0003 — superseded the tools/notion/ this section originally
                             #   described. One hosted MCP endpoint for every third-party app
                             #   (Notion included), not a per-vendor stdio server.
  index.ts                  # buildPipedreamMcpServerConfig(...) — one McpServerConfig per
                             #   connection (x-pd-app-slug/external-user-id/project-id/env headers)
  client.ts                 # mintAccessToken, createConnectToken — real OAuth against Pipedream
  sync.ts                   # refreshes pipedream_tool_cache from a live tools/list call
  tool-classification.ts    # hand-reviewed override table -> cached MCP annotation -> "write" fail-safe
  repository.ts              # pipedream_connections / _connection_scopes / _tool_cache DB surface

scripts/
  inspect-mcp-tools.ts       # one-off: connect via @modelcontextprotocol/sdk, print real tool list
  check-pipedream-annotations.ts  # CI cross-check: tool-classification.ts's overrides vs. a live tools/list
```

## Session construction, concretely

```ts
const capabilities = await resolveAccess(db, ctx);                    // identity/ — already built
const { mcpServers, allowedTools } = resolveSessionTools(capabilities); // agent/capabilities.ts
const persona = await loadPersona();                                   // agent/persona/
const context = await assembleContext(db, message, capabilities);      // agent/context.ts
const pending = await loadPendingConfirmation(db, message.senderJid);  // agent/confirmation.ts

const session = await createRockySession(
  { model: config.model.main, systemPrompt: buildSystemPrompt(persona, "chat"),
    allowedTools, mcpServers, permissionMode: "default" },
  { onPermission: (req) => handlePermission(req, { db, senderJid: message.senderJid, allowedTools, pending }) },
);
session.send(buildTurnPrompt(context, message.text));
for await (const event of session.events) { /* text_delta -> transport.send(); result -> break */ }
await session.close();
```

`handlePermission` is where ADR 0011 §3's three layers actually meet: it re-checks `allowedTools`
(layer 2, defense in depth even though the session was already scoped), classifies the tool name
via `tool-classification.ts` (layer 3's input), and for a `"write"` classification either passes
through an already-approved `pending` row or denies with the ask-first message and records a new
one.

## Case analysis

The full 14-case best-to-worst list lives in ADR 0011 (it's the design rationale, not a separate
copy here). The cases most worth a test each, because they're the ones that would otherwise fail
silently:

- **Case 6/7** (capability excludes a tool → the model never has it) — the model should have no way
  to even attempt a call it lacks the capability for; test `resolveSessionTools` directly, not just
  the permission handler, since layer 1/2 are supposed to make layer 3 unreachable for this case.
- **Case 2-5** (confirmation flow: approve, decline, ambiguous, expire) — the four `pending_confirmations`
  state transitions, tested against a fixed clock (`src/lib/time.ts`'s `Clock`, never `new Date()`
  directly in `confirmation.ts`).
- **Case 8** (two senders, independent pending rows) — keyed correctly by `contactJid`, not by chat
  or globally.
- **Case 13** (dry run) — a write attempt under `ANYA_DRY_RUN=true` never reaches
  `pending_confirmations` at all, not just "doesn't execute the real tool."
- **Case 14** (unreviewed new tool name) — `classifyTool` on a name absent from
  `tool-classification.ts` returns `"write"`, never `"read"` or throws.

## Why a fake `AgentSession`, not a real `claude` CLI, in `pnpm test`

`rocky/index.ts` spawns an actual `claude` binary as a child process — not something `pnpm test`
can or should depend on (no binary guaranteed present in CI, no `ANTHROPIC_API_KEY` guaranteed
set, and a real call costs money and is non-deterministic). `agent/fake/` implements the same
`AgentSession` shape rocky-proxy's `core` package defines, driven by a test-supplied script of
events — the same fake-adapter pattern already used for `WhatsAppTransport`.
Everything in `turn.ts`, `confirmation.ts`, and `capabilities.ts` is tested against the fake.

The real `claude-cli` provider end to end is exercised by **`scripts/mock-whatsapp.ts`**
(ADR 0012), not a dedicated `*.live.test.ts` file — run manually, real credentials required (or
none at all: verified 2026-08-11 that `claude-cli` authenticates off the CLI's own
already-logged-in session without `ANTHROPIC_API_KEY` set). This is a stronger check than an
isolated rocky-proxy contract test would be: it proves the *whole* pipeline — trigger gate,
capability resolution, session construction, a real reply — not just that a session can be
opened.

## Setting up a new Pipedream app's tool classification (operator step, superseded 2026-08-13)

Notion, and every other third-party app, now goes through `tools/pipedream/` (plan 0003) rather
than a dedicated per-vendor MCP server — this replaces the Notion-specific runbook this section
originally described:

1. Connect the app for real via `connect_app` (chat tool, `tools/connections/server.ts`) — this is
   the only way to get a real, live tool list; nothing here is guessed from Pipedream's docs (ADR
   0011 §4's fail-safe, generalised).
2. `tools/pipedream/sync.ts` refreshes `pipedream_tool_cache` from that connection's real
   `tools/list` call, including whatever `readOnlyHint`/`destructiveHint` annotations Pipedream
   itself returns — a pre-fill, never the authority (measured: Pipedream's own annotations were
   100% present across 5 apps/93 tools in verification, but treat a gap the same as the Notion
   case below found).
3. Add or update a hand-reviewed row in `tool-classification.ts`'s `PIPEDREAM_TOOL_OVERRIDES` for
   any tool whose annotation is missing, wrong, or ambiguous from its name alone (verified case:
   the *official* Notion MCP server left 12 of 24 tools with no annotation at all, including two
   genuine reads) — this table always wins over the cached annotation.
4. `pnpm check:pipedream-annotations` (`scripts/check-pipedream-annotations.ts`) is the CI
   cross-check: it diffs the hand-reviewed overrides against a live `tools/list` call so drift is
   caught automatically rather than only at the next manual review.
5. Anything not yet classified — no override, no usable cached annotation — defaults to `"write"`
   (ADR 0011 §4's fail-safe) rather than silently trusting an absent or stale signal.

## Stickers, inbound images, and the mock testing environment (ADR 0012)

Full rationale and alternatives (why a text marker, not an MCP tool; why enum-constrained, not
free text; sticker asset provenance): `docs/decisions/0012-stickers-images-and-the-mock-testing-environment.md`.
The mechanics, briefly:

- **Sending a sticker** is not a tool call — it's part of composing the reply. The model ends its
  text with `[[sticker:mood]]`; `agent/sticker-marker.ts`'s `extractStickerMarker` strips it and
  validates the mood against `agent/persona/stickers/manifest.ts`'s own keys
  (`isStickerMood`) before `AgentTurnResult.sticker` is ever set. An unrecognised mood is dropped,
  never sent — the manifest is the single source of truth for what "a valid mood" even means, so
  the model can never invent one.
- **`handle-message.ts`** is what actually sends it, after the dry-run gate (a chosen sticker is
  blocked by `ANYA_DRY_RUN=true` exactly like a text reply) and a `transport.capabilities.stickers`
  check (never assume every adapter supports it — `agents/conventions/vendor-adapters.md` rule 4).
- **Receiving an image** is `InboundMessage.image: InboundImage | null` — populated only when the
  vendor's mimetype mapped onto one of the four types rocky-proxy's `ImageAttachment` accepts
  (`transport/zaileys/normalise.ts`'s `toInboundImage`). `download()` is lazy — never called before
  the trigger gate has already decided the message is addressed to Anya. `turn.ts` threads it into
  the session's `MessageInput` as a base64 `ImageAttachment` only when present.
- **The `text === null` gate bug**: checking `message.text === null` alone before deciding "nothing
  for Anya to respond to" would silently drop every uncaptioned image. The gate is
  `message.text === null && message.image === null` — caught in review before it shipped, not
  after (ADR 0012's own record of this).
