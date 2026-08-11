/**
 * Read/write classification for @notionhq/notion-mcp-server's tool names —
 * the data ADR 0011 §4 requires this to be: verified by actually connecting
 * to the running server and listing its real tools, never guessed or
 * transcribed from documentation.
 *
 * **Provenance**: verified 2026-08-11 against `@notionhq/notion-mcp-server@2.5.1`
 * by connecting with the official `@modelcontextprotocol/sdk` client over
 * stdio and calling `tools/list` directly (`scripts/inspect-mcp-tools.ts` is
 * the reusable form of that same check). A placeholder token is sufficient —
 * confirmed empirically that tool *listing* does not require a valid Notion
 * token; only actually calling a tool does.
 *
 * Two independent web-research passes on this same package, done before this
 * verification, returned two different and both-wrong naming conventions
 * (`retrieve-page-markdown`-style and `notion-search`-style) — neither
 * matches the real `API-`-prefixed names below. That mismatch is exactly why
 * this table exists as verified data rather than an inferred pattern: do not
 * "fix" these names to match something read in a blog post or README without
 * re-running the inspection script and confirming against the real output.
 *
 * Classification rule applied below: a tool that only retrieves, lists,
 * searches, or queries is "read" even where Notion's own REST API happens to
 * use POST for the HTTP verb (search and data-source queries are read-only
 * operations that need a request body for filters, not mutations) — judged
 * from each tool's actual description, not from the HTTP-verb-shaped prefix
 * in its name.
 */

export type ToolClassification = "read" | "write";

/**
 * Every tool name confirmed present in `@notionhq/notion-mcp-server@2.5.1`'s
 * real `tools/list` response, reviewed one by one. Anything NOT in this map —
 * a future package version's new or renamed tool — falls through to
 * {@link classifyTool}'s fail-safe default, never to an inferred guess.
 */
const REVIEWED_NOTION_TOOLS: Readonly<Record<string, ToolClassification>> = {
  "API-get-user": "read",
  "API-get-users": "read",
  "API-get-self": "read",
  "API-post-search": "read",
  "API-get-block-children": "read",
  "API-patch-block-children": "write",
  "API-retrieve-a-block": "read",
  "API-update-a-block": "write",
  "API-delete-a-block": "write",
  "API-retrieve-a-page": "read",
  "API-patch-page": "write",
  "API-post-page": "write",
  "API-retrieve-a-page-property": "read",
  "API-retrieve-a-comment": "read",
  "API-create-a-comment": "write",
  "API-query-data-source": "read",
  "API-retrieve-a-data-source": "read",
  "API-update-a-data-source": "write",
  "API-create-a-data-source": "write",
  "API-list-data-source-templates": "read",
  "API-retrieve-a-database": "read",
  "API-move-page": "write",
  "API-retrieve-page-markdown": "read",
  "API-update-page-markdown": "write",
};

export const REVIEWED_NOTION_TOOL_NAMES: readonly string[] = Object.keys(
  REVIEWED_NOTION_TOOLS,
);

/**
 * Fail-safe by construction (ADR 0011 §4 and case 14): a tool name this
 * table has never reviewed is classified "write", never "read" — so a
 * package upgrade that adds or renames a tool can only ever result in an
 * unnecessary confirmation prompt, never a silently-allowed mutation.
 */
export function classifyTool(toolName: string): ToolClassification {
  return REVIEWED_NOTION_TOOLS[toolName] ?? "write";
}

export function readToolNames(): readonly string[] {
  return REVIEWED_NOTION_TOOL_NAMES.filter(
    (name) => REVIEWED_NOTION_TOOLS[name] === "read",
  );
}

export function writeToolNames(): readonly string[] {
  return REVIEWED_NOTION_TOOL_NAMES.filter(
    (name) => REVIEWED_NOTION_TOOLS[name] === "write",
  );
}
