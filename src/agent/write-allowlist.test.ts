/**
 * Pure-function coverage for `checkWriteAllowlist` — plan 0008 §4.5 promised
 * this and it was never actually added at the time (found in adversarial
 * review, 2026-08-22); everything until now was covered only through
 * `permissions.live.test.ts`'s real-Postgres suite. This file needs no
 * database and no live services — every input here is already-known data,
 * matching this module's own header claim ("no model call anywhere in this
 * file").
 */
import { describe, expect, it, vi } from "vitest";
import { checkWriteAllowlist, type WriteAllowlistConfig } from "./write-allowlist.js";
import { WORKSPACE_MCP_SERVER_NAME } from "../tools/workspace/server.js";
import type { ResourceScope } from "../scope/types.js";
import { toJid } from "../transport/jid.js";

const PRIVATE_SCOPE: ResourceScope = {
  kind: "private",
  ownerJid: toJid("919000000001@s.whatsapp.net"),
};
const GROUP_SCOPE: ResourceScope = {
  kind: "group",
  groupJid: toJid("120363000000000001@g.us"),
};

function silentLog() {
  return { log: { warn: vi.fn() } };
}

const ENABLED: WriteAllowlistConfig = { enabled: true, workspacePathPrefixes: ["scratch/"] };
const DISABLED: WriteAllowlistConfig = { enabled: false, workspacePathPrefixes: ["scratch/"] };

describe("checkWriteAllowlist", () => {
  it("matches write_file under an allowed prefix from a private ambient scope", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).not.toBeNull();
  });

  it("never matches when the feature is disabled, even for an otherwise-matching call", () => {
    const reason = checkWriteAllowlist(
      DISABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches a path outside the allowed prefix", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "reports/q3.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches from a group ambient scope, even under an allowed prefix with no scope argument", () => {
    // The real gap found in adversarial review 2026-08-22 — see
    // write-allowlist.ts's own header. A group's ambient workspace is
    // shared, never eligible for this mechanism.
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      GROUP_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches when ambientScope is null", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      null,
    );
    expect(reason).toBeNull();
  });

  it("never matches when the call also names an explicit, different scope", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi", scope: { kind: "group", label: "Design" } },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches a path that traverses out of the prefix via .. segments", () => {
    // The second real gap found in adversarial review — raw string
    // .startsWith() on an un-normalized path let "scratch/../notes.md"
    // match, though it resolves outside scratch/ entirely.
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/../notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("still matches a legitimate nested path whose .. segments never actually leave the prefix", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/sub/../notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).not.toBeNull();
  });

  it("never matches an absolute path", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "/etc/passwd", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("treats an operator-configured prefix without a trailing slash as if it had one", () => {
    // Defensive, module-own normalization — config/index.ts's own transform
    // already does this on the real env var, but this module's contract
    // shouldn't silently depend on every caller having gone through that.
    const config: WriteAllowlistConfig = { enabled: true, workspacePathPrefixes: ["scratch"] };
    const shouldMatch = checkWriteAllowlist(
      config,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(shouldMatch).not.toBeNull();

    // The actual footgun this closes: a same-named-but-different file must
    // never match just because it shares the bare "scratch" string.
    const shouldNotMatch = checkWriteAllowlist(
      config,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "write_file",
      { path: "scratch-secrets.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(shouldNotMatch).toBeNull();
  });

  it("never matches a different tool on the workspace server", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      WORKSPACE_MCP_SERVER_NAME,
      "delete_file",
      { path: "scratch/notes.md" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches a same-named tool on a different server — keyed on (server, tool), not tool name alone", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      "some_other_server",
      "write_file",
      { path: "scratch/notes.md", content: "hi" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("never matches a memory/roles/connections tool, even given a path-shaped argument — the explicit carve-out", () => {
    const reason = checkWriteAllowlist(
      ENABLED,
      silentLog(),
      "anya_memory",
      "share",
      { path: "scratch/notes.md", memoryId: "m-1" },
      PRIVATE_SCOPE,
    );
    expect(reason).toBeNull();
  });

  it("fails toward no-match, never a match, when given non-object input", () => {
    expect(
      checkWriteAllowlist(
        ENABLED,
        silentLog(),
        WORKSPACE_MCP_SERVER_NAME,
        "write_file",
        "not an object",
        PRIVATE_SCOPE,
      ),
    ).toBeNull();
    expect(
      checkWriteAllowlist(
        ENABLED,
        silentLog(),
        WORKSPACE_MCP_SERVER_NAME,
        "write_file",
        null,
        PRIVATE_SCOPE,
      ),
    ).toBeNull();
  });

  it("fails toward no-match when path is missing or not a string", () => {
    expect(
      checkWriteAllowlist(
        ENABLED,
        silentLog(),
        WORKSPACE_MCP_SERVER_NAME,
        "write_file",
        { content: "hi" },
        PRIVATE_SCOPE,
      ),
    ).toBeNull();
    expect(
      checkWriteAllowlist(
        ENABLED,
        silentLog(),
        WORKSPACE_MCP_SERVER_NAME,
        "write_file",
        { path: 42, content: "hi" },
        PRIVATE_SCOPE,
      ),
    ).toBeNull();
  });
});
