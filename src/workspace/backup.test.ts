import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWorkspaceSnapshot, restoreWorkspaceSnapshot } from "./backup.js";

let sourceDir: string;
let restoreDir: string;

beforeEach(async () => {
  sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-backup-src-"));
  restoreDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-backup-dst-"));
});

afterEach(async () => {
  await fs.rm(sourceDir, { recursive: true, force: true });
  await fs.rm(restoreDir, { recursive: true, force: true });
});

describe("buildWorkspaceSnapshot / restoreWorkspaceSnapshot", () => {
  it("round-trips a flat file", async () => {
    await fs.writeFile(path.join(sourceDir, "notes.txt"), "hello workspace");
    const snapshot = await buildWorkspaceSnapshot(sourceDir);

    await restoreWorkspaceSnapshot(restoreDir, snapshot);
    const restored = await fs.readFile(
      path.join(restoreDir, "notes.txt"),
      "utf8",
    );
    expect(restored).toBe("hello workspace");
  });

  it("round-trips nested directories, recreating parents", async () => {
    await fs.mkdir(path.join(sourceDir, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(sourceDir, "a", "b", "deep.txt"), "deep");
    const snapshot = await buildWorkspaceSnapshot(sourceDir);

    await restoreWorkspaceSnapshot(restoreDir, snapshot);
    const restored = await fs.readFile(
      path.join(restoreDir, "a", "b", "deep.txt"),
      "utf8",
    );
    expect(restored).toBe("deep");
  });

  it("round-trips binary content byte-for-byte", async () => {
    const binary = Buffer.from([0, 1, 2, 255, 254, 253, 128, 64]);
    await fs.writeFile(path.join(sourceDir, "blob.bin"), binary);
    const snapshot = await buildWorkspaceSnapshot(sourceDir);

    await restoreWorkspaceSnapshot(restoreDir, snapshot);
    const restored = await fs.readFile(path.join(restoreDir, "blob.bin"));
    expect(restored.equals(binary)).toBe(true);
  });

  it("a root that doesn't exist yet produces a valid, empty snapshot", async () => {
    const neverCreated = path.join(sourceDir, "never-created");
    const snapshot = await buildWorkspaceSnapshot(neverCreated);

    await restoreWorkspaceSnapshot(restoreDir, snapshot);
    const entries = await fs.readdir(restoreDir);
    expect(entries).toEqual([]);
  });

  it("restore is additive: a pre-existing file the snapshot never captured survives", async () => {
    await fs.writeFile(path.join(sourceDir, "captured.txt"), "captured");
    const snapshot = await buildWorkspaceSnapshot(sourceDir);

    await fs.writeFile(path.join(restoreDir, "untouched.txt"), "leave me alone");
    await restoreWorkspaceSnapshot(restoreDir, snapshot);

    const untouched = await fs.readFile(
      path.join(restoreDir, "untouched.txt"),
      "utf8",
    );
    expect(untouched).toBe("leave me alone");
    const captured = await fs.readFile(
      path.join(restoreDir, "captured.txt"),
      "utf8",
    );
    expect(captured).toBe("captured");
  });

  it("captures multiple files across multiple directories in one snapshot", async () => {
    await fs.writeFile(path.join(sourceDir, "top.txt"), "top");
    await fs.mkdir(path.join(sourceDir, "sub"));
    await fs.writeFile(path.join(sourceDir, "sub", "nested.txt"), "nested");

    const snapshot = await buildWorkspaceSnapshot(sourceDir);
    await restoreWorkspaceSnapshot(restoreDir, snapshot);

    expect(await fs.readFile(path.join(restoreDir, "top.txt"), "utf8")).toBe(
      "top",
    );
    expect(
      await fs.readFile(path.join(restoreDir, "sub", "nested.txt"), "utf8"),
    ).toBe("nested");
  });
});
