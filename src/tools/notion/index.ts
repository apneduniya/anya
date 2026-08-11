/**
 * Builds the `McpServerConfig` (from `@rocky-proxy/core`, re-exported by
 * `@rocky-proxy/sdk` — see `agents/conventions/vendor-adapters.md`: "Do NOT
 * wrap @rocky-proxy/sdk", so this returns rocky-proxy's own contract type
 * directly rather than a wrapper) for the official Notion MCP server.
 *
 * Verified against the real package (`@notionhq/notion-mcp-server@2.5.1`,
 * see `tool-classification.ts` for the full provenance note): it runs as a
 * stdio server via `npx -y @notionhq/notion-mcp-server`, reading a single
 * `NOTION_TOKEN` env var — no OAuth needed for an internal integration
 * (docs/decisions/0011-agent-runtime-and-notion-mcp.md).
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";

export const NOTION_MCP_SERVER_NAME = "notion";
const NOTION_MCP_PACKAGE = "@notionhq/notion-mcp-server";

export interface NotionMcpConfig {
  readonly token: string;
}

/**
 * Returns `undefined` when no token is configured — the caller
 * (`agent/capabilities.ts`) omits the server entirely in that case (ADR
 * 0011 §3 layer 1), rather than registering a server that would fail to
 * connect on every session.
 */
export function buildNotionMcpServerConfig(
  config: NotionMcpConfig,
): McpServerConfig | undefined {
  if (config.token.length === 0) return undefined;
  return {
    type: "stdio",
    command: "npx",
    args: ["-y", NOTION_MCP_PACKAGE],
    env: { NOTION_TOKEN: config.token },
  };
}
