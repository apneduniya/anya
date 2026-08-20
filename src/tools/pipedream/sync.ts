/**
 * Refreshes `pipedream_tool_cache` for one app by connecting to Pipedream's
 * real API and listing its current actions — the "verified by connecting and
 * listing, never guessed" step ADR 0011 §4 requires, generalised from a
 * one-time manual check (`scripts/inspect-mcp-tools.ts`, for Notion's fixed
 * package) to a repeatable operation, because Pipedream's tool set for an app
 * can change between refreshes in a way a pinned npm package version cannot.
 *
 * **Unexecuted.** No Pipedream account exists yet to refresh against — see
 * `client.ts`'s header. This function is the seam a real run would go
 * through; it has not itself been run.
 */
import type { Db } from "../../db/index.js";
import type { Logger } from "../../lib/logger.js";
import type { Clock } from "../../lib/time.js";
import { listAppTools, mintAccessToken } from "./client.js";
import type { PipedreamConfig } from "./index.js";
import { replaceToolCache } from "./repository.js";

export interface SyncResult {
  readonly appSlug: string;
  readonly toolCount: number;
}

/**
 * One app's full refresh: mint a token, list every action, replace the cache
 * wholesale. Never merges with the previous cache — a tool Pipedream stopped
 * exposing must stop being permitted the moment this runs, not linger until
 * some other cleanup notices.
 */
export async function refreshAppToolCache(
  db: Db,
  clock: Clock,
  config: PipedreamConfig,
  appSlug: string,
  log: Logger,
): Promise<SyncResult> {
  try {
    const token = await mintAccessToken(config);
    const tools = await listAppTools(config, token, appSlug);
    await replaceToolCache(db, clock, appSlug, tools);
    log.info(
      { appSlug, toolCount: tools.length },
      "pipedream sync: refreshed one app's tool cache",
    );
    return { appSlug, toolCount: tools.length };
  } catch (err: unknown) {
    log.error(
      { err, appSlug },
      "pipedream sync: failed to refresh this app's tool cache",
    );
    throw err;
  }
}
