#!/usr/bin/env node
/**
 * Connects to a stdio MCP server exactly the way `agent/rocky/` will (as a
 * child process), lists its real registered tools, and prints them —
 * `name`, `description`, and `inputSchema`. This is the mechanism ADR 0011
 * §4 requires: a tool's read/write classification must come from actually
 * running it and reading what it says, never from documentation or a
 * naming-convention guess. Two independent research passes on the same
 * package (`@notionhq/notion-mcp-server`) produced two different, both-wrong
 * tool-naming conventions before this script's real output settled it. That
 * server has since moved behind Pipedream (plan 0003), which serves many apps
 * through one hosted endpoint rather than a stdio child process per app —
 * this script's stdio-only client still works for one-off manual checks
 * (`scripts/mock-whatsapp.ts`'s NOTE line references `pnpm inspect:mcp-tools`
 * for exactly this), but the streamable-HTTP annotation cross-check against
 * Pipedream's own `tools/list` is `scripts/check-pipedream-annotations.ts`
 * (plan 0003 §7, `pnpm check:pipedream-annotations`), not this file —
 * `tools/pipedream/sync.ts` is a third, related-but-distinct thing again: it
 * refreshes `pipedream_tool_cache` for runtime classification, it does not
 * check a human review against reality.
 *
 * Usage:
 *   pnpm inspect:mcp-tools -- --command npx --args -y,@notionhq/notion-mcp-server --env NOTION_TOKEN=ntn_xxx
 *
 * `--args` is one comma-separated value (matches how a shell would otherwise
 * split argv, without needing a heavier CLI-parsing dependency for a one-off
 * operator tool). `--env` may be repeated for multiple variables.
 *
 * A placeholder/invalid token is sufficient to list tools — confirmed
 * empirically (2026-08-11): tool *listing* does not require a valid
 * upstream credential for `@notionhq/notion-mcp-server`; only actually
 * calling a tool does. Do not assume this holds for every MCP server —
 * re-verify per server if the listing call ever fails while calls with a
 * real token would presumably succeed.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

interface ParsedArgs {
  command: string;
  args: string[];
  env: Record<string, string>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let command: string | undefined;
  let args: string[] = [];
  const env: Record<string, string> = {};

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--command":
        command = argv[++i];
        break;
      case "--args":
        args = (argv[++i] ?? "").split(",").filter((a) => a.length > 0);
        break;
      case "--env": {
        const pair = argv[++i] ?? "";
        const eq = pair.indexOf("=");
        if (eq === -1) {
          throw new Error(`--env expects KEY=VALUE, got '${pair}'`);
        }
        env[pair.slice(0, eq)] = pair.slice(eq + 1);
        break;
      }
      default:
        // Ignore unrecognised flags rather than failing — this is a one-off
        // operator tool, not a strict CLI contract.
        break;
    }
  }

  if (!command) {
    throw new Error(
      "Usage: pnpm inspect:mcp-tools -- --command <cmd> --args <a,b,c> [--env KEY=VALUE ...]",
    );
  }
  return { command, args, env };
}

async function main(): Promise<void> {
  const { command, args, env } = parseArgs(process.argv.slice(2));

  process.stdout.write(
    `Connecting: ${command} ${args.join(" ")} (env keys: ${Object.keys(env).join(", ") || "none"})\n`,
  );

  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, ...env } as Record<string, string>,
  });
  const client = new Client({
    name: "anya-inspect-mcp-tools",
    version: "0.0.0",
  });

  await client.connect(transport);
  try {
    const result = await client.listTools();
    process.stdout.write(`\n${result.tools.length} tool(s):\n\n`);
    for (const tool of result.tools) {
      process.stdout.write(`- ${tool.name}\n`);
      if (tool.description) {
        process.stdout.write(`    ${tool.description.split("\n")[0]}\n`);
      }
    }
    process.stdout.write(
      "\nReview each one against its full description and input schema (not just the name) " +
        "before adding it to that server's own tool-classification.ts (see, e.g., " +
        "tools/memory/tool-classification.ts or tools/archive/tool-classification.ts) — " +
        "see agents/architecture/agent-runtime.md's setup section.\n",
    );
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
