import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWorkspaceSnapshot, restoreWorkspaceSnapshot } from "./backup.js";

const gzipAsync = promisify(gzip);

/** A snapshot never produced by `buildWorkspaceSnapshot` itself — crafted
 * directly to exercise `restoreWorkspaceSnapshot`'s own validation against a
 * corrupted or tampered blob (the real, confirmed threat this fix closes:
 * a compromised R2 key/bucket/credential). */
async function craftSnapshot(
  entries: readonly { path: string; contentBase64: string }[],
): Promise<Buffer> {
  return await gzipAsync(Buffer.from(JSON.stringify(entries), "utf8"));
}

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

    await fs.writeFile(
      path.join(restoreDir, "untouched.txt"),
      "leave me alone",
    );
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

  it("refuses a snapshot entry whose path escapes the restore root, and writes nothing outside it", async () => {
    const snapshot = await craftSnapshot([
      {
        path: "../outside-victim.txt",
        contentBase64: Buffer.from("attacker-controlled").toString("base64"),
      },
    ]);

    await expect(
      restoreWorkspaceSnapshot(restoreDir, snapshot),
    ).rejects.toThrow(/does not resolve inside the workspace root/);

    const escapedPath = path.join(
      path.dirname(restoreDir),
      "outside-victim.txt",
    );
    await expect(fs.access(escapedPath)).rejects.toThrow();
  });

  it("refuses the whole restore (nothing written) when only one of several entries escapes the root", async () => {
    const snapshot = await craftSnapshot([
      {
        path: "legit.txt",
        contentBase64: Buffer.from("fine").toString("base64"),
      },
      {
        path: "../../etc/escape-attempt.txt",
        contentBase64: Buffer.from("bad").toString("base64"),
      },
    ]);

    await expect(
      restoreWorkspaceSnapshot(restoreDir, snapshot),
    ).rejects.toThrow();
    const entries = await fs.readdir(restoreDir);
    expect(entries).toEqual([]);
  });

  it("refuses a snapshot whose shape doesn't match (never trusts the parse)", async () => {
    const malformed = await gzipAsync(
      Buffer.from(JSON.stringify([{ notAPath: 123 }]), "utf8"),
    );
    await expect(
      restoreWorkspaceSnapshot(restoreDir, malformed),
    ).rejects.toThrow(/did not match the expected shape/);
  });
});
