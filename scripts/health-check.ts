#!/usr/bin/env node
/**
 * Real host-resource monitoring (plan 0005 Phase 7, edge case CD6) — ADR
 * 0004 names `t3.small` (2 GB) as "the practical floor," and plan 0005 is
 * explicit that pino logs alone won't catch a slow memory/disk exhaustion
 * before it takes the whole box down. This is the thing that actually
 * checks, rather than a monitoring dashboard this codebase has no vendor
 * for — no new dependency: `node:os`/`node:fs` give real numbers, the same
 * `createLogger` every other process here uses gives one consistent log
 * stream, and a non-zero exit code is the actual alerting hook, left to
 * whatever wraps this (see the doc comment on `main`'s bottom for how).
 *
 * **Also checks liveness, added 2026-08-21 after a real two-hour outage.**
 * Host resources alone would not have caught it: the box was fine, memory,
 * load and disk all logged `ok` every five minutes for the entire outage,
 * while Anya was dead. Nor would `systemctl is-active` (the unit flapped in
 * and out of active on a 10s restart cycle) or "does somebody hold the
 * leadership lock" (a leaked pooler backend held it the whole time with no
 * process behind it). See `checkLeadership` for the signal that does work.
 *
 * Usage: `pnpm health-check` (interactive) or from a systemd timer/cron —
 * see agents/workflows/vm-deployment.md. Exits 0 when everything is under
 * threshold, 1 when anything breaches one, 2 on a check failing to run at
 * all (e.g. `fs.statfsSync` on a path that doesn't exist) — distinct exit
 * codes so a wrapper can tell "the box is unhealthy" apart from "this
 * script itself is broken."
 */
import { freemem, loadavg, totalmem, cpus } from "node:os";
import { existsSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/index.js";
import { connect, type LockHolder } from "../src/db/index.js";
import { createLogger, type Logger } from "../src/lib/logger.js";

const execFileAsync = promisify(execFile);

/** Percent of total RAM in use before this is worth waking someone up for.
 * Not the same as "OOM imminent" — the point is to catch a slow leak or a
 * runaway `claude` CLI subprocess well before the kernel OOM-killer has to
 * make the call, per ADR 0004's own "t3.small is the practical floor." */
const MEMORY_WARN_PERCENT = 85;

/** `loadavg()[0]` (1-minute) divided by CPU count, as a percent. A single
 * Node process plus occasional `claude` CLI subprocesses shouldn't sustain
 * above this on a `t3.small`'s 2 vCPUs outside of an active turn. */
const LOAD_WARN_PERCENT = 90;

/** Percent of the install directory's filesystem in use. Nothing
 * irreplaceable lives on this box (ADR 0004 constraint 1), but the WhatsApp
 * session, workspaces, and the dedicated Claude config dir do live here
 * locally, and a full disk fails every one of them at once. */
const DISK_WARN_PERCENT = 90;

interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: Record<string, unknown>;
}

function checkMemory(): CheckResult {
  const total = totalmem();
  const free = freemem();
  const usedPercent = Math.round(((total - free) / total) * 100);
  return {
    name: "memory",
    ok: usedPercent < MEMORY_WARN_PERCENT,
    detail: { usedPercent, totalMb: Math.round(total / 1024 / 1024) },
  };
}

function checkLoad(): CheckResult {
  const [oneMinute] = loadavg();
  const cpuCount = cpus().length;
  const percentOfCapacity = Math.round(((oneMinute ?? 0) / cpuCount) * 100);
  return {
    name: "load",
    ok: percentOfCapacity < LOAD_WARN_PERCENT,
    detail: { oneMinuteLoadAvg: oneMinute, cpuCount, percentOfCapacity },
  };
}

/**
 * Walks up from `path` to the nearest existing ancestor directory. Found in
 * review 2026-08-15: `config.workspace.rootDir` (`.anya-workspaces` by
 * default) is created lazily by Anya's own process on first write, so it
 * doesn't exist yet on a fresh VM before `anya.service` has ever started —
 * exactly the state `agents/workflows/vm-deployment.md`'s "First start" step
 * instructs running this script against, and `statfsSync` on a missing path
 * threw `ENOENT` straight through to `main`'s catch (exit 2, "this script is
 * broken") instead of the intended exit-1 "unhealthy" signal. A single-disk
 * VM (ADR 0004, `deploy/anya.service`'s `ReadWritePaths`) never mounts a
 * separate filesystem under the workspace path, so the nearest existing
 * ancestor's disk usage is a correct proxy, not a misleading one from a
 * different filesystem.
 */
export function nearestExistingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break; // reached the filesystem root
    current = parent;
  }
  return current;
}

export function checkDisk(path: string): CheckResult {
  const resolvedPath = nearestExistingAncestor(path);
  const stats = statfsSync(resolvedPath);
  const total = stats.blocks * stats.bsize;
  const free = stats.bfree * stats.bsize;
  const usedPercent = Math.round(((total - free) / total) * 100);
  return {
    name: "disk",
    ok: usedPercent < DISK_WARN_PERCENT,
    detail: {
      path: resolvedPath,
      usedPercent,
      totalMb: Math.round(total / 1024 / 1024),
    },
  };
}

/**
 * How stale the leader's last database activity may be before this calls it
 * dead. `src/index.ts` re-asserts leadership every `LEADERSHIP_REASSERT_MS`
 * (60s), so a healthy holder is never more than ~60s idle — measured on the
 * real deployment at 09:38:44 then 09:39:44, exactly 60s apart. Three
 * intervals of slack, so one slow tick is not an alert. Seconds, not
 * milliseconds, because the value it is compared against comes from Postgres
 * as seconds — see `LockHolder.idleSeconds`.
 */
const LEADERSHIP_STALE_SECONDS = 3 * 60;

/**
 * Is a live Anya actually holding the leadership lock right now?
 *
 * Separated from the IO so the decision is testable without a database, and
 * because the decision is the part that was hard to get right. Three signals
 * were considered and two rejected on evidence from the 2026-08-21 outage:
 *
 * - `systemctl is-active anya` — the unit flapped between active and failed on
 *   a 10s restart cycle, so this was `true` on most samples during the outage.
 * - "does the lock have a holder" — true for the entire outage. A pooled
 *   backend held a leaked lock with nothing behind it, which is precisely the
 *   state that looks healthiest and is worst.
 * - **the holder's last activity** — this one discriminates. A live leader
 *   queries every 60s; a leaked lock's holder had been idle for hours.
 *
 * Reads `holder.idleSeconds`, which Postgres computes, rather than diffing a
 * timestamp against this process's own clock — see that field's doc comment for
 * the negative-idle reading that made the difference concrete.
 */
export function evaluateLeadership(holder: LockHolder | null): CheckResult {
  if (holder === null) {
    return { name: "leadership", ok: false, detail: { holder: null, reason: "nobody holds it" } };
  }
  if (holder.idleSeconds === null) {
    // `pg_stat_activity` can withhold columns for a backend owned by another
    // role. Unknown is not healthy, but say which it is.
    return {
      name: "leadership",
      ok: false,
      detail: { pid: holder.pid, reason: "holder's last activity is not visible" },
    };
  }

  return {
    name: "leadership",
    ok: holder.idleSeconds <= LEADERSHIP_STALE_SECONDS,
    detail: {
      pid: holder.pid,
      client: holder.clientAddr,
      idleSeconds: Math.round(holder.idleSeconds),
      staleAfterSeconds: LEADERSHIP_STALE_SECONDS,
    },
  };
}

/** `finally`, so a failing query cannot leak a connection that — since
 * `connect` sets `max_lifetime: null` — would never be recycled either. */
async function checkLeadership(databaseUrl: string): Promise<CheckResult> {
  const handle = connect(databaseUrl);
  try {
    return evaluateLeadership(await handle.describeLockHolder());
  } finally {
    await handle.close();
  }
}

/**
 * Hands the failure to whatever the deployment already uses for alerting.
 *
 * The message goes in `ANYA_ALERT_MESSAGE`, never spliced into the command
 * string: it carries a client address and other values read straight out of
 * the database, and interpolating those into a shell command is an injection
 * vector for no benefit. Bounded and never allowed to throw — an alerting
 * hook that can crash the health check has made things worse, not better.
 */
async function runAlertCommand(command: string, message: string, log: Logger): Promise<void> {
  try {
    await execFileAsync("/bin/sh", ["-c", command], {
      env: { ...process.env, ANYA_ALERT_MESSAGE: message },
      timeout: 20_000,
    });
    log.info("health-check: alert command ran");
  } catch (error: unknown) {
    log.error({ err: error }, "health-check: alert command failed");
  }
}

/**
 * Tells the external dead-man's switch this run happened, and how it went.
 *
 * The counterpart to `runAlertCommand`, covering the case that one structurally
 * cannot: an alert command runs on the VM, so it is silent exactly when the VM
 * is gone. Here the monitor alerts on the *absence* of pings, so a dead box, a
 * severed network or a provider incident all surface — none of which anything
 * running on the box could report.
 *
 * `POST`, so the summary rides along as the request body and the monitor's own
 * log shows *why*, not just that something failed (healthchecks.io keeps the
 * first 100 kB of it). Bounded, never throws, and never logs the URL — that URL
 * is capability-bearing.
 */
async function pingHealthMonitor(
  pingUrl: string,
  ok: boolean,
  body: string,
  log: Logger,
): Promise<void> {
  // `/fail` is the documented failure endpoint; the bare URL is success.
  // Trailing slashes trimmed so a copy-pasted URL with one still works.
  const url = ok ? pingUrl : `${pingUrl.replace(/\/+$/, "")}/fail`;
  try {
    const response = await fetch(url, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      log.info({ ok }, "health-check: pinged the external monitor");
    } else {
      // Reports the status, deliberately not the URL.
      log.warn({ status: response.status }, "health-check: monitor ping rejected");
    }
  } catch (error: unknown) {
    log.warn({ err: error }, "health-check: monitor ping failed");
  }
}

/**
 * The wiring hook: this function alone decides pass/fail per check; nothing
 * downstream (a systemd timer's `OnFailure=`, a cron wrapper piping stderr
 * to `mail`, a webhook curl) is built here, since this codebase has no
 * chosen alerting vendor — adding one without being asked would be exactly
 * the "dependency without a recorded reason" AGENTS.md warns against. This
 * script's contract is: real numbers, one consistent log line per check,
 * and a non-zero exit code. Whatever alerting exists on the actual
 * deployment wraps around that contract.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({ level: config.logLevel, pretty: false });

  const results: CheckResult[] = [
    checkMemory(),
    checkLoad(),
    checkDisk(config.workspace.rootDir),
    await checkLeadership(config.databaseUrl),
  ];

  const failed = results.filter((result) => !result.ok);
  for (const result of results) {
    if (result.ok) {
      log.info(result.detail, `health-check: ${result.name} ok`);
    } else {
      log.warn(result.detail, `health-check: ${result.name} over threshold`);
    }
  }

  const summary =
    failed.length > 0
      ? `anya health-check failed: ${failed.map((r) => `${r.name} ${JSON.stringify(r.detail)}`).join("; ")}`
      : `anya health-check ok: ${results.map((r) => r.name).join(", ")}`;

  if (failed.length > 0 && config.alertCommand !== undefined) {
    await runAlertCommand(config.alertCommand, summary, log);
  }

  // Unconditional, including on success: the ping has to happen when things are
  // fine, or the dead-man's switch has nothing to notice the absence of.
  if (config.healthPingUrl !== undefined) {
    await pingHealthMonitor(config.healthPingUrl, failed.length === 0, summary, log);
  }

  process.exitCode = failed.length > 0 ? 1 : 0;
}

/**
 * Only when run as a script, never on import.
 *
 * `scripts/health-check.test.ts` imports this module for `checkDisk` and
 * `evaluateLeadership`, and until now that ran `main()` as a side effect —
 * visible as a stray "failed to run" line in every `pnpm test`. Harmless while
 * the only consequence was a log line; not harmless now that a failure can
 * invoke `ANYA_ALERT_COMMAND`, which on a developer machine with a real `.env`
 * would fire a real alert from a unit test run.
 */
const runDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (runDirectly)
  main().catch((error: unknown) => {
    // Exit 2 is "this script is broken", distinct from exit 1's "the box is
    // unhealthy" — but it still means nobody is checking, so it alerts too. A
    // monitoring script that fails silently is the same silence it exists to
    // prevent. Config is re-read here rather than hoisted because a failure in
    // `loadConfig` itself is one of the ways `main` can throw.
    const message = `health-check: failed to run — ${String(error)}`;
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;

    try {
      const { alertCommand, healthPingUrl } = loadConfig();
      const log = createLogger({ level: "error", pretty: false });
      if (alertCommand !== undefined) void runAlertCommand(alertCommand, message, log);
      // Best-effort. If `loadConfig` itself is what threw, neither of these
      // runs — survivable precisely because a dead-man's switch alerts on
      // silence, so no ping is itself the signal.
      if (healthPingUrl !== undefined) void pingHealthMonitor(healthPingUrl, false, message, log);
    } catch {
      // Nothing left to do — stderr above is the last word.
    }
  });
