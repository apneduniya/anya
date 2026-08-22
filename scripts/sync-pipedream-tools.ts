#!/usr/bin/env node
/**
 * Refreshes `pipedream_tool_cache` for every app this organization actually
 * has a connection to — `tools/pipedream/sync.ts`'s `refreshAppToolCache`
 * (client-credentials-authenticated, real `tools/list` call, wholesale
 * cache replace) had existed since plan 0003 but had **no caller anywhere**:
 * not a script, not a scheduler tick, nothing run on `connect_app`. Found
 * 2026-08-22 tracing a real production failure — two live Gmail connections
 * existed, both correctly created and not revoked, and every one of Gmail's
 * tools was completely unmounted on every turn since, because
 * `resolvePipedreamSessionTools` (`tools/pipedream/account-source.ts`) skips
 * a connection entirely once it finds zero visible tools, and
 * `loadCachedTools` had nothing to return for `app_slug = 'gmail'` — the row
 * simply never existed. `pipedream_tool_cache` at the time held exactly two
 * apps (`notion`, stale since 2026-08-13; `test_app`, a live-test artifact),
 * neither of them anything a real person had connected.
 *
 * This script is one of three parts of the fix. `connect_app` in
 * `tools/connections/server.ts` refreshes an app's cache itself (with one
 * retry) the moment a first connection to it is made, so a newly connected
 * app doesn't depend on anyone remembering to run this. `deploy/anya-
 * pipedream-sync.service`/`.timer` runs this script itself every 6 hours on
 * a provisioned VM (wired into `scripts/provision-vm.sh`), so an
 * already-cached app doesn't silently go stale forever if Pipedream changes
 * what it exposes. This script is what an operator runs by hand for the one
 * thing neither of those covers: apps connected *before* either fix shipped
 * (exactly today's incident) or a deployment not running the systemd timer
 * (Docker/host-mode local dev, or before a VM has been re-provisioned).
 *
 * Re-runnable by construction, like `backfill:embeddings` — `refreshAppToolCache`
 * always replaces its target app's cache wholesale, so running this twice in a
 * row is a no-op the second time modulo timestamps.
 *
 * Usage:
 *   pnpm sync:pipedream-tools              # every app with an active connection
 *   pnpm sync:pipedream-tools -- gmail      # just one app slug
 */
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { getOrganization } from "../src/identity/organization.js";
import { loadActiveConnections } from "../src/tools/pipedream/repository.js";
import { createLogger, systemClock } from "../src/lib/index.js";
import { refreshAppToolCache } from "../src/tools/pipedream/sync.js";

const config = loadConfig();
const log = createLogger({ level: config.logLevel, pretty: true });

if (config.pipedream.clientId.length === 0) {
  log.error("PIPEDREAM_CLIENT_ID is not set — nothing to sync.");
  process.exit(1);
}

// `pnpm sync:pipedream-tools -- gmail` passes the literal `--` separator
// straight through into argv (tsx doesn't strip it) — found live, running
// this script for the first time: `process.argv[2]` was `"--"`, not
// `"gmail"`, and silently matched zero connections instead of erroring.
const requestedSlug = process.argv.slice(2).find((a) => a !== "--");
const handle = await connect(config.databaseUrl);

try {
  const org = await getOrganization(handle.db, config.organizationSlug || undefined);
  // Not process.exit() here — this sits inside the try, and exiting the
  // process immediately would skip the `finally` block's `handle.close()`
  // below (found in review). Falling through to an empty appSlugs list
  // instead lets the same "nothing to sync" logging path handle it and the
  // connection close normally, same as any other empty-result run.
  const activeConnections =
    org === null
      ? []
      : requestedSlug
        ? await loadActiveConnections(handle.db, org.id, requestedSlug)
        : await loadActiveConnections(handle.db, org.id);
  if (org === null) {
    log.error("no organization found — nothing to sync (see `pnpm seed:org`).");
    process.exitCode = 1;
  }

  // `loadActiveConnections` is the same "revokedAt IS NULL, fresh per call"
  // read every real turn uses — a revoked connection's app is deliberately
  // excluded here, same reasoning: nothing live still needs its tools cached.
  const appSlugs = [...new Set(activeConnections.map((c) => c.appSlug))];

  if (appSlugs.length === 0 && org !== null) {
    log.info("no active pipedream_connections found — nothing to sync.");
  }

  // Concurrent, not one-at-a-time — found in review: the sibling self-heal
  // logic this script's own header references (`tools/pipedream/account-
  // source.ts`) refreshes its distinct apps with `Promise.all`, and a
  // sequential loop here paid wall-clock time proportional to the number of
  // connected apps for no correctness benefit, same fix as that file's own
  // review round.
  const results = await Promise.allSettled(
    appSlugs.map((appSlug) =>
      refreshAppToolCache(handle.db, systemClock, config.pipedream, appSlug, log),
    ),
  );
  let failed = 0;
  results.forEach((result, i) => {
    const appSlug = appSlugs[i];
    if (result.status === "fulfilled") {
      log.info(result.value, "sync-pipedream-tools: refreshed");
    } else {
      failed += 1;
      log.error(
        { err: result.reason, appSlug },
        "sync-pipedream-tools: failed to refresh this app — continuing",
      );
    }
  });

  if (failed > 0) process.exitCode = 1;
} finally {
  await handle.close();
}
