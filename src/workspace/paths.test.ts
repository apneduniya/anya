import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import {
  resolveWithinWorkspace,
  workspaceDirName,
  workspaceRoot,
} from "./paths.js";

const owner = toJid("919876500001@s.whatsapp.net");
const group = toJid("120363000000000001@g.us");

describe("workspaceDirName", () => {
  it("is stable and distinct per scope kind", () => {
    expect(workspaceDirName({ kind: "private", ownerJid: owner })).toBe(
      `private:${owner}`,
    );
    expect(workspaceDirName({ kind: "group", groupJid: group })).toBe(
      `group:${group}`,
    );
    expect(workspaceDirName({ kind: "organisers" })).toBe("organisers");
    expect(workspaceDirName({ kind: "internal" })).toBe("internal");
  });

  it("gives two different owners two different names", () => {
    const other = toJid("919876500002@s.whatsapp.net");
    expect(workspaceDirName({ kind: "private", ownerJid: owner })).not.toBe(
      workspaceDirName({ kind: "private", ownerJid: other }),
    );
  });
});

describe("workspaceRoot", () => {
  it("joins the base dir and the scope's own directory name", () => {
    const root = workspaceRoot("/tmp/base", { kind: "internal" });
    expect(root).toBe("/tmp/base/internal");
  });

  it("resolves a relative base dir to an absolute path", () => {
    const root = workspaceRoot("relative-base", { kind: "internal" });
    expect(root.startsWith("/")).toBe(true);
  });
});

describe("resolveWithinWorkspace", () => {
  const root = "/tmp/base/private:owner";

  it("allows a plain relative path", () => {
    const result = resolveWithinWorkspace(root, "notes.txt");
    expect(result).toEqual({ ok: true, absolutePath: `${root}/notes.txt` });
  });

  it("allows a nested relative path", () => {
    const result = resolveWithinWorkspace(root, "sub/dir/file.txt");
    expect(result).toEqual({
      ok: true,
      absolutePath: `${root}/sub/dir/file.txt`,
    });
  });

  it("allows the root itself via '.'", () => {
    const result = resolveWithinWorkspace(root, ".");
    expect(result).toEqual({ ok: true, absolutePath: root });
  });

  it("rejects an empty path", () => {
    expect(resolveWithinWorkspace(root, "")).toEqual({
      ok: false,
      reason: "empty",
    });
  });

  it("rejects a literal '..' escape", () => {
    expect(resolveWithinWorkspace(root, "../other-scope/secret")).toEqual({
      ok: false,
      reason: "traversal",
    });
  });

  it("rejects a deeply nested '..' escape that still resolves outside", () => {
    expect(
      resolveWithinWorkspace(root, "a/b/c/../../../../etc/passwd"),
    ).toEqual({ ok: false, reason: "traversal" });
  });

  it("rejects an absolute path outright, never reinterpreting it as relative", () => {
    expect(resolveWithinWorkspace(root, "/etc/passwd")).toEqual({
      ok: false,
      reason: "traversal",
    });
  });

  it("rejects a path that only looks like an escape via a shared string prefix", () => {
    // A naive `startsWith(root)` check (without the trailing separator) would
    // wrongly allow this, since "/tmp/base/private:owner-evil" starts with
    // "/tmp/base/private:owner" as a bare string.
    const sibling = "/tmp/base/private:owner-evil/file.txt";
    const result = resolveWithinWorkspace(
      root,
      "../private:owner-evil/file.txt",
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected rejection");
    // Confirm the sibling path is genuinely outside root, not a fluke of this test.
    expect(sibling.startsWith(root)).toBe(true);
    expect(sibling.startsWith(`${root}/`)).toBe(false);
  });
});
