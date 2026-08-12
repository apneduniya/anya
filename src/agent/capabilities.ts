/**
 * ADR 0011 §3: the resolved `CapabilityKey` set becomes a session's tool
 * surface, in three independent layers — this module is layers 1 and 2.
 * Layer 3 (`PermissionHandler`, the confirmation gate) is `permissions.ts`.
 *
 * Pure given its inputs — no DB, no I/O — so it's tested directly rather
 * than only indirectly through a full session construction.
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";
import type { CapabilityKey } from "../identity/capabilities.js";
import {
  ARCHIVE_MCP_SERVER_NAME,
  ARCHIVE_TOOL_NAMES,
} from "../tools/archive/server.js";
import {
  MEMORY_MCP_SERVER_NAME,
  MEMORY_TOOL_NAMES,
} from "../tools/memory/server.js";
import {
  buildNotionMcpServerConfig,
  NOTION_MCP_SERVER_NAME,
  type NotionMcpConfig,
} from "../tools/notion/index.js";
import {
  readToolNames,
  writeToolNames,
} from "../tools/notion/tool-classification.js";

/** Every MCP server name this codebase can construct a session with — the
 * fixed list `mcpServerNameOf`/`unqualifyMcpTool` check a qualified tool
 * name against. New servers register themselves here, not by teaching this
 * module their name some other way. */
const KNOWN_MCP_SERVER_NAMES = [
  NOTION_MCP_SERVER_NAME,
  MEMORY_MCP_SERVER_NAME,
  ARCHIVE_MCP_SERVER_NAME,
] as const;

export { MEMORY_TOOL_NAMES, ARCHIVE_TOOL_NAMES };

/**
 * The Claude CLI's built-in tools, denied by bare name so they are removed from
 * the model's context entirely.
 *
 * Anya reaches every capability she has through MCP (ADR 0011 §3), so not one of
 * these is ever wanted — and the alternative to naming them is worse than it
 * looks. Rocky has no session-level tool restriction: `core/src/options.ts`'s
 * `tools` field belongs to a *subagent definition*, and `claude-cli` never
 * passes `--tools`. So without this, `Bash`, `Write` and `Edit` are live in every
 * session on the deployment host, stopped by exactly one thing — a single deny
 * in `permissions.ts`.
 *
 * Bare names, deliberately: per the CLI reference, a bare name in
 * `--disallowedTools` "removes the matching tools from Claude's context", where a
 * scoped rule like `Bash(rm *)` would leave the tool available and filter calls.
 * Removal is what's wanted; a tool she cannot see is one she cannot be talked
 * into trying.
 *
 * **This list is defence in depth, never the boundary.** It is transcribed from
 * Claude Code's own docs and will go stale the moment a release adds a tool, so
 * it must not be what makes the system safe. The boundary stays
 * `permissions.ts`'s deny for any name absent from `permittedTools`, which covers
 * a tool that does not exist yet precisely because it enumerates nothing.
 */
export const DENIED_BUILTIN_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "AskUserQuestion",
] as const;

export interface SessionToolConfig {
  readonly mcpServers: Record<string, McpServerConfig>;
  /**
   * Every tool this session may use *at all* — reads and writes both. This is
   * ADR 0011 §3 layer 2, and it is what `permissions.ts` re-checks: a tool
   * absent from here is denied outright, never merely questioned.
   */
  readonly permittedTools: readonly string[];
  /**
   * The subset handed to the SDK as its own `allowedTools`: **read-classified
   * tools only**.
   *
   * The split is not a refinement, it fixes a hole. `--allowedTools` means
   * *pre-approved* to the Claude CLI, so a tool listed there never produces a
   * `can_use_tool` control request (`vendor/rocky-proxy/claude-cli/src/
   * options.ts:50` builds the flag; `transport.ts:189` is where the handler
   * would otherwise be invoked). Layer 2 therefore does not compose with layer
   * 3 — it *suppresses* it. Every write tool listed in `allowedTools` ran with
   * no confirmation at all.
   *
   * Caught by walking a real share through `pnpm mock:whatsapp`: the grant row
   * landed in `scope_grants` while `pending_confirmations` stayed empty. No test
   * could have found it — `permissions.live.test.ts` calls the handler directly,
   * so it proves the handler's logic and says nothing about whether the handler
   * is ever *reached*.
   *
   * So writes are deliberately left out of the SDK's list. With
   * `permissionMode: "default"` an unlisted tool is neither pre-approved nor
   * blocked: the CLI asks, `onPermission` answers, and the gate runs.
   */
  readonly preApprovedTools: readonly string[];
}

/** The Agent SDK / Claude CLI convention for an MCP-server tool name in
 * `allowedTools`/`disallowedTools` — verified against Claude Code's own
 * docs, not assumed: `mcp__<server-name>__<tool-name>`. Distinct from the
 * `ServerName:tool_name` format the direct Messages API/Agent Skills use —
 * this one applies because `claude-cli` shells out to the `claude` CLI
 * binary, not the raw API. Exported so `turn.ts` can qualify the memory
 * server's tool names the same way, after it's actually started one. */
export function qualifyMcpTool(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

/**
 * Layer 1 (server omission) + layer 2 (allowedTools restriction).
 *
 * No Notion capability at all → the server is never included in
 * `mcpServers` — not "disallowed," absent. Either Notion capability granted
 * → the server is included, but `allowedTools` restricts to exactly the
 * classified tool names that capability covers: read-only names for
 * `ask_status` alone, read+write names when `notion_write` is also held.
 * `notion_write` alone (without `ask_status`) still gets read tools too —
 * write access without the ability to look anything up first would be a
 * strange, unusable grant, and nothing in the capability catalog's intent
 * suggests `notion_write` should exclude reading.
 */
export function resolveSessionTools(
  capabilities: ReadonlySet<CapabilityKey>,
  notion: NotionMcpConfig,
): SessionToolConfig {
  const hasNotionAccess =
    capabilities.has("ask_status") || capabilities.has("notion_write");
  const empty = { mcpServers: {}, permittedTools: [], preApprovedTools: [] };
  if (!hasNotionAccess) return empty;

  const notionServer = buildNotionMcpServerConfig(notion);
  if (!notionServer) return empty;

  const reads = readToolNames().map((name) =>
    qualifyMcpTool(NOTION_MCP_SERVER_NAME, name),
  );
  const writes = capabilities.has("notion_write")
    ? writeToolNames().map((name) =>
        qualifyMcpTool(NOTION_MCP_SERVER_NAME, name),
      )
    : [];

  return {
    mcpServers: { [NOTION_MCP_SERVER_NAME]: notionServer },
    // Writes are permitted but never pre-approved — see `preApprovedTools`.
    permittedTools: [...reads, ...writes],
    preApprovedTools: reads,
  };
}

/** Which known server a qualified tool name belongs to, or `null` if it
 * doesn't match any of `KNOWN_MCP_SERVER_NAMES` — `permissions.ts` uses
 * this to pick the right classifier (Notion's vendor-verified one, or
 * `tools/memory/tool-classification.ts`'s self-authored one) instead of
 * assuming every tool is Notion's. */
export function mcpServerNameOf(qualifiedName: string): string | null {
  for (const serverName of KNOWN_MCP_SERVER_NAMES) {
    if (qualifiedName.startsWith(`mcp__${serverName}__`)) return serverName;
  }
  return null;
}

/** The bare tool name a `PermissionRequest.toolName` arrives as, stripped of
 * whichever known server's `mcp__<server>__` qualifier it actually carries —
 * generalized beyond Notion once a second self-authored server
 * (`tools/memory/`) existed to also qualify its tool names this same way. */
export function unqualifyMcpTool(qualifiedName: string): string {
  const serverName = mcpServerNameOf(qualifiedName);
  if (serverName === null) return qualifiedName;
  return qualifiedName.slice(`mcp__${serverName}__`.length);
}
