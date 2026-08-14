import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkDisk, nearestExistingAncestor } from "./health-check.js";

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
