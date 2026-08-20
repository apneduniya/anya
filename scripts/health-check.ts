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
import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/lib/logger.js";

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
  ];

  let anyFailed = false;
  for (const result of results) {
    if (result.ok) {
      log.info(result.detail, `health-check: ${result.name} ok`);
    } else {
      anyFailed = true;
      log.warn(result.detail, `health-check: ${result.name} over threshold`);
    }
  }

  process.exitCode = anyFailed ? 1 : 0;
}

main().catch((error: unknown) => {
  process.stderr.write(`health-check: failed to run — ${String(error)}\n`);
  process.exitCode = 2;
});
