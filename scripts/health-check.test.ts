import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LockHolder } from "../src/db/index.js";
import { checkDisk, evaluateLeadership, nearestExistingAncestor } from "./health-check.js";

let tempDir: string;

beforeAll(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-health-check-test-"));
});

afterAll(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe("nearestExistingAncestor", () => {
  it("returns the path itself when it already exists", () => {
    expect(nearestExistingAncestor(tempDir)).toBe(tempDir);
  });

  it("walks up past several missing levels to the nearest existing ancestor", () => {
    const missing = path.join(tempDir, "workspaces", "nested", "deep");
    expect(nearestExistingAncestor(missing)).toBe(tempDir);
  });
});

describe("checkDisk", () => {
  it("reports a real, non-throwing disk-usage number for a workspace root that hasn't been created yet", () => {
    // Reproduces the exact first-run state from
    // agents/workflows/vm-deployment.md: `config.workspace.rootDir`
    // (`.anya-workspaces`) doesn't exist until Anya's own process first
    // writes to it — `checkDisk` must resolve to the nearest existing
    // ancestor rather than throwing ENOENT straight through to `main`'s
    // catch (exit 2, "this script is broken" instead of exit 1, "unhealthy").
    const neverCreated = path.join(tempDir, ".anya-workspaces");
    const result = checkDisk(neverCreated);
    expect(result.name).toBe("disk");
    expect(typeof result.detail.usedPercent).toBe("number");
    expect(result.detail.path).toBe(tempDir);
  });
});

/**
 * The signal that has to discriminate. Two plausible-looking alternatives were
 * both true throughout the 2026-08-21 outage — the unit was `active` on most
 * samples, and the lock did have a holder — so these tests are written against
 * the states that outage actually produced, not against invented ones.
 */
describe("evaluateLeadership", () => {
  const holder = (overrides: Partial<LockHolder> = {}): LockHolder => ({
    pid: 6768,
    clientAddr: "10.53.90.168",
    state: "idle",
    backendStartedAt: "2026-08-21T08:51:43.000Z",
    lastActivityAt: "2026-08-21T09:59:30.000Z",
    idleSeconds: 30,
    ...overrides,
  });

  it("passes for a leader that re-asserted within the last minute", () => {
    // What a healthy deployment looks like: `LEADERSHIP_REASSERT_MS` is 60s,
    // so 30s idle is mid-cycle and entirely normal.
    const result = evaluateLeadership(holder());

    expect(result.ok).toBe(true);
    expect(result.detail).toMatchObject({ pid: 6768, idleSeconds: 30 });
  });

  it("fails when nobody holds the lock", () => {
    expect(evaluateLeadership(null).ok).toBe(false);
  });

  it("fails on a LEAKED lock — a holder that exists but has gone quiet", () => {
    // The outage state, and the whole reason this check reads idle time rather
    // than just counting holders: a pooled backend held the lock for two hours
    // with no process behind it. "Somebody holds it" was true the entire time
    // Anya was dead, so a holder-exists check would have reported healthy.
    const result = evaluateLeadership(holder({ idleSeconds: 7200 }));

    expect(result.ok).toBe(false);
    expect(result.detail).toMatchObject({ idleSeconds: 7200 });
  });

  it("fails, rather than assuming health, when the holder's activity is not visible", () => {
    expect(evaluateLeadership(holder({ idleSeconds: null })).ok).toBe(false);
  });

  it("tolerates one missed re-assert but not three", () => {
    // The threshold is 3 intervals of slack on purpose — a single slow tick
    // must not page anyone.
    expect(evaluateLeadership(holder({ idleSeconds: 120 })).ok).toBe(true);
    expect(evaluateLeadership(holder({ idleSeconds: 210 })).ok).toBe(false);
  });

  it("passes on a slightly negative idle time rather than reporting nonsense", () => {
    // Real reading from the first run on the live VM: `idleSeconds: -3`. The
    // database's clock and the box's clock disagree by a couple of seconds,
    // which is ordinary. Postgres now computes the interval so this can only
    // come from its own clock moving, but a small negative must still read as
    // "very recently active" — the direction it actually means.
    expect(evaluateLeadership(holder({ idleSeconds: -3 })).ok).toBe(true);
  });
});
