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

export interface SessionToolConfig {
  readonly mcpServers: Record<string, McpServerConfig>;
  readonly allowedTools: readonly string[];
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
  if (!hasNotionAccess) return { mcpServers: {}, allowedTools: [] };

  const notionServer = buildNotionMcpServerConfig(notion);
  if (!notionServer) return { mcpServers: {}, allowedTools: [] };

  const allowedTools = readToolNames().map((name) =>
    qualifyMcpTool(NOTION_MCP_SERVER_NAME, name),
  );
  if (capabilities.has("notion_write")) {
    allowedTools.push(
      ...writeToolNames().map((name) =>
        qualifyMcpTool(NOTION_MCP_SERVER_NAME, name),
      ),
    );
  }

  return {
    mcpServers: { [NOTION_MCP_SERVER_NAME]: notionServer },
    allowedTools,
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
