#!/usr/bin/env node
/**
 * Plan 0003 §7: the CI annotation cross-check. Diffs `tool-classification.ts`'s
 * `PIPEDREAM_TOOL_OVERRIDES` table — a human review — against what
 * Pipedream's real MCP `tools/list` currently reports for each overridden
 * tool, failing on **disagreement** while tolerating absence: an override
 * always wins over the live annotation regardless of what this script finds,
 * so this only asks "does the override still agree with reality," never
 * "should this tool have an override at all."
 *
 * `scripts/inspect-mcp-tools.ts`'s own header explains why this isn't an
 * extension of that script: it's a stdio-only client for a one-off manual
 * check of a single npm-packaged server (e.g. the old
 * `@notionhq/notion-mcp-server`). Pipedream is reached over streamable HTTP,
 * many apps through one hosted endpoint, so this needs `client.ts`'s real
 * connection machinery instead.
 *
 * Needs no database at all — `PIPEDREAM_TOOL_OVERRIDES` is a static, in-code
 * table, so only Pipedream API credentials are required, not an organization
 * or any live connections.
 *
 * Usage: pnpm check:pipedream-annotations
 */
import { loadConfig } from "../src/config/index.js";
import {
  listAppTools,
  mintAccessToken,
} from "../src/tools/pipedream/client.js";
import {
  classifyFromAnnotationOnly,
  listOverrideEntries,
  type OverrideEntry,
} from "../src/tools/pipedream/tool-classification.js";

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.pipedream.clientId.length === 0) {
    process.stdout.write(
      "PIPEDREAM_CLIENT_ID is not set — nothing to check.\n",
    );
    return;
  }

  const overrides = listOverrideEntries();
  if (overrides.length === 0) {
    process.stdout.write(
      "PIPEDREAM_TOOL_OVERRIDES is empty — nothing to check yet.\n",
    );
    return;
  }

  const byApp = new Map<string, OverrideEntry[]>();
  for (const entry of overrides) {
    const list = byApp.get(entry.appSlug) ?? [];
    list.push(entry);
    byApp.set(entry.appSlug, list);
  }

  const token = await mintAccessToken(config.pipedream);
  let disagreements = 0;
  let missing = 0;

  for (const [appSlug, entries] of byApp) {
    const liveTools = await listAppTools(config.pipedream, token, appSlug);
    const byName = new Map(liveTools.map((t) => [t.toolName, t]));

    for (const entry of entries) {
      const live = byName.get(entry.toolName);
      if (!live) {
        missing++;
        process.stdout.write(
          `? ${appSlug}:${entry.toolName} — override exists but Pipedream no longer lists this tool at all. Review it.\n`,
        );
        continue;
      }

      const fromAnnotation = classifyFromAnnotationOnly({
        readOnlyHint: live.readOnlyHint,
        destructiveHint: live.destructiveHint,
        idempotentHint: live.idempotentHint,
      });
      if (fromAnnotation !== entry.classification) {
        disagreements++;
        process.stdout.write(
          `x ${appSlug}:${entry.toolName} — override says "${entry.classification}", but the live ` +
            `annotation now says "${fromAnnotation}" (readOnlyHint=${live.readOnlyHint}, ` +
            `destructiveHint=${live.destructiveHint}). Re-review this tool.\n`,
        );
      } else {
        process.stdout.write(
          `. ${appSlug}:${entry.toolName} — agrees with the live annotation.\n`,
        );
      }
    }
  }

  if (disagreements > 0 || missing > 0) {
    process.stderr.write(
      `\n${disagreements} override(s) disagree with Pipedream's current annotations, ` +
        `${missing} override(s) reference a tool Pipedream no longer lists.\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `\nAll ${overrides.length} override(s) agree with Pipedream's current annotations.\n`,
    );
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
