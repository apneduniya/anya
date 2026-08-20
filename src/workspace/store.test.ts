import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import {
  openWorkspaceStore,
  WorkspacePathViolationError,
  WorkspaceQuotaExceededError,
} from "./store.js";
import { workspaceRoot } from "./paths.js";

let baseDir: string;

const owner = toJid("919876500101@s.whatsapp.net");
const otherOwner = toJid("919876500102@s.whatsapp.net");

beforeAll(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-workspace-test-"));
});

afterAll(async () => {
  await fs.rm(baseDir, { recursive: true, force: true });
});

describe("openWorkspaceStore", () => {
  it("writes a file, reads it back", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: owner,
    });
    await store.put("notes.txt", Buffer.from("hello"));
    const read = await store.get("notes.txt");
    expect(read?.toString("utf8")).toBe("hello");
  });

  it("returns null for a file that was never written", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: owner,
    });
    expect(await store.get("never-written.txt")).toBeNull();
  });

  it("writes into a nested directory, creating parents as needed", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "group",
      groupJid: toJid("120363000000000101@g.us"),
    });
    await store.put("a/b/c/deep.txt", Buffer.from("deep"));
    expect((await store.get("a/b/c/deep.txt"))?.toString()).toBe("deep");
    expect(await store.list("a/b/c")).toContain("deep.txt");
  });

  it("keeps two different scopes' workspaces fully separate", async () => {
    const mine = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: owner,
    });
    const theirs = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: otherOwner,
    });
    await mine.put("secret.txt", Buffer.from("mine"));
    expect(await theirs.get("secret.txt")).toBeNull();
  });

  it("deletes a file; deleting an already-gone file is not an error", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "internal",
    });
    await store.put("gone.txt", Buffer.from("x"));
    await store.deleteFile("gone.txt");
    expect(await store.get("gone.txt")).toBeNull();
    await expect(store.deleteFile("gone.txt")).resolves.toBeUndefined();
  });

  it("rejects a literal path-traversal write", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "organisers",
    });
    await expect(
      store.put("../../escaped.txt", Buffer.from("x")),
    ).rejects.toThrow(WorkspacePathViolationError);
  });

  it("rejects reading through a symlink created inside the workspace that points outside it", async () => {
    const scope = {
      kind: "private" as const,
      ownerJid: toJid(`919876500${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    };
    const store = openWorkspaceStore(baseDir, 1024 * 1024, scope);
    await store.put("bootstrap.txt", Buffer.from("x")); // ensures the root exists
    const root = workspaceRoot(baseDir, scope);
    const outsideTarget = path.join(baseDir, "outside-target.txt");
    await fs.writeFile(outsideTarget, "outside");
    await fs.symlink(outsideTarget, path.join(root, "escape-link"));

    // A pure string check on "escape-link" alone would pass (it's a plain
    // relative name with no ".." in it) — this is exactly the case that
    // needs real symlink resolution, not just path normalisation, and it's
    // the whole reason `realPathEscapesRoot` exists rather than a bare
    // `path.resolve`+`startsWith` check.
    await expect(store.get("escape-link")).rejects.toThrow(
      WorkspacePathViolationError,
    );
  });

  it("rejects writing through a symlink created inside the workspace that points outside it (leaf, not just parent)", async () => {
    const scope = {
      kind: "private" as const,
      ownerJid: toJid(`919876501${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    };
    const store = openWorkspaceStore(baseDir, 1024 * 1024, scope);
    await store.put("bootstrap.txt", Buffer.from("x")); // ensures the root exists
    const root = workspaceRoot(baseDir, scope);
    const outsideTarget = path.join(baseDir, "put-outside-target.txt");
    await fs.writeFile(outsideTarget, "original outside content");
    await fs.symlink(outsideTarget, path.join(root, "escape-write-link"));

    // Found in review 2026-08-14: `put` previously validated only the
    // parent directory's real path, never the leaf itself — a symlink
    // whose parent is legitimately inside the workspace but whose own
    // target resolves outside it sailed straight through, and
    // `fs.writeFile` wrote through the symlink to the external file.
    await expect(
      store.put("escape-write-link", Buffer.from("attacker-controlled")),
    ).rejects.toThrow(WorkspacePathViolationError);

    const outsideContent = await fs.readFile(outsideTarget, "utf8");
    expect(outsideContent).toBe("original outside content");
  });

  it("enforces the quota before completing a write that would exceed it", async () => {
    const store = openWorkspaceStore(baseDir, 10, {
      kind: "private",
      ownerJid: toJid(`919876500${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    });
    await expect(store.put("big.txt", Buffer.alloc(11))).rejects.toThrow(
      WorkspaceQuotaExceededError,
    );
  });

  it("allows a write that lands exactly at the quota", async () => {
    const store = openWorkspaceStore(baseDir, 10, {
      kind: "private",
      ownerJid: toJid(`919876500${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    });
    await expect(
      store.put("exact.txt", Buffer.alloc(10)),
    ).resolves.toBeUndefined();
  });

  it("reports usage across nested files, not just the top level", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: toJid(`919876500${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    });
    await store.put("a.txt", Buffer.alloc(5));
    await store.put("sub/b.txt", Buffer.alloc(7));
    expect(await store.usageBytes()).toBe(12);
  });

  it("list on a directory that was never created returns empty, not an error", async () => {
    const store = openWorkspaceStore(baseDir, 1024 * 1024, {
      kind: "private",
      ownerJid: toJid(`919876500${randomUUID().slice(0, 3)}@s.whatsapp.net`),
    });
    expect(await store.list(".")).toEqual([]);
  });
});
