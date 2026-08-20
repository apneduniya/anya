/**
 * Shared helper for `*.live.test.ts` files that drive a real MCP client
 * against one of this codebase's self-authored tool servers
 * (`tools/roles/`, `tools/connections/`, `tools/automations/`,
 * `agent/share-confirmation.live.test.ts`) — extracted after the fourth
 * byte-identical copy (agents/conventions/vendor-adapters.md's own DRY rule:
 * "extract a helper only after the third real occurrence").
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

/** Flattens an MCP `callTool` result's text content blocks into one string,
 * the shape every one of this codebase's own tool servers returns. */
export function textOf(
  result: Awaited<ReturnType<Client["callTool"]>>,
): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("\n");
}
