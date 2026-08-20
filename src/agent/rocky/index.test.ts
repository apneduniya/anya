/**
 * The provider-selection decision, tested through the injected probe seams —
 * the real ones shell out to the `claude` binary and read a real
 * settings.json off disk, neither of which a unit test can install, log out
 * of, or safely rely on the current machine's own account having a
 * particular shape.
 *
 * This exists because the shipped version of this logic was inert: it probed
 * only `auth.status()`, which answers `true` straight from
 * `process.env.ANTHROPIC_API_KEY` before ever looking for the binary. Since
 * every entry point runs with `--env-file=.env`, any machine with a key
 * resolved to `claude-cli` — including machines with no `claude` installed,
 * which then failed to spawn on every single turn — and the `claude` branch
 * below was unreachable code that no test would ever have reached either.
 *
 * `checkPermissionModeSafe`/`checkPermissionModeUnsafe` below always inject
 * an explicit result — the real `checkClaudePermissionMode` reads whatever
 * Claude Code identity happens to be active on the machine running this
 * suite, which is exactly the kind of environment-dependent state a unit
 * test must not depend on (found the hard way: every real profile on the
 * machine this was built on turned out to have auto-mode configured one way
 * or another, which made the *first* version of these tests fail against
 * real disk state rather than the fixed behaviour they're meant to pin).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../lib/logger.js";
import {
  NoUsableClaudeProviderError,
  UnsafeClaudePermissionModeError,
  checkClaudePermissionMode,
  resolveDefaultProvider,
  type ClaudePermissionModeCheck,
} from "./index.js";

const log = createLogger({ level: "silent", pretty: false });

const cliUsable = async () => true;
const cliUnusable = async () => false;

const checkPermissionModeSafe = (): ClaudePermissionModeCheck => ({
  unsafe: false,
  effectiveDir: "/fake/safe-dir",
});
const checkPermissionModeUnsafe = (): ClaudePermissionModeCheck => ({
  unsafe: true,
  effectiveDir: "/fake/unsafe-dir",
  reason: 'has permissions.defaultMode set to "auto"',
});

describe("resolveDefaultProvider", () => {
  it("prefers the CLI when the device has a usable one with a safe permission mode", async () => {
    expect(
      await resolveDefaultProvider(
        "",
        log,
        null,
        cliUsable,
        checkPermissionModeSafe,
      ),
    ).toBe("claude-cli");
  });

  it("still prefers the CLI when an API key is also configured", async () => {
    expect(
      await resolveDefaultProvider(
        "sk-key",
        log,
        null,
        cliUsable,
        checkPermissionModeSafe,
      ),
    ).toBe("claude-cli");
  });

  // The case the old probe got wrong, and the whole reason this function
  // exists: a valid key and no usable CLI must reach the direct-API provider,
  // not try to spawn a binary that isn't there.
  it("falls back to the direct API provider when the CLI is unusable but a key is set", async () => {
    expect(
      await resolveDefaultProvider(
        "sk-key",
        log,
        null,
        cliUnusable,
        checkPermissionModeSafe,
      ),
    ).toBe("claude");
  });

  it("fails loudly at boot when neither path is available", async () => {
    await expect(
      resolveDefaultProvider(
        "",
        log,
        null,
        cliUnusable,
        checkPermissionModeSafe,
      ),
    ).rejects.toBeInstanceOf(NoUsableClaudeProviderError);
  });

  /**
   * Real, live-verified bug this guards against — not a hypothetical.
   * A working, authenticated claude-cli session is necessary but not
   * sufficient: verified directly against the raw stream-json protocol that
   * an account with auto-mode configured (either `permissions.defaultMode`
   * or a populated `autoMode.environment` block — see
   * `checkClaudePermissionMode`'s own doc comment) resolves both a real
   * `Bash` call and a real MCP tool call with zero `control_request` frames
   * ever sent, silently bypassing this codebase's entire write-confirmation
   * gate underneath a technically-working session.
   */
  it("refuses the CLI outright when the account's permission mode is unsafe, rather than silently using it", async () => {
    await expect(
      resolveDefaultProvider(
        "",
        log,
        null,
        cliUsable,
        checkPermissionModeUnsafe,
      ),
    ).rejects.toBeInstanceOf(UnsafeClaudePermissionModeError);
  });

  // Deliberately NOT a fallback to the direct-API provider even though a key
  // is configured and would otherwise work — that would silently switch
  // this turn's billing from the subscription to metered API usage as a
  // side effect of a safety check nobody asked to trade cost for (the exact
  // incident `turn.ts`'s own `RunTurnDeps.provider` doc comment already
  // named once, for a different cause). A misconfigured permission mode
  // needs fixing, not routing around.
  it("does not fall back to the API-key provider when the CLI is unsafe, even if a key is configured", async () => {
    await expect(
      resolveDefaultProvider(
        "sk-key",
        log,
        null,
        cliUsable,
        checkPermissionModeUnsafe,
      ),
    ).rejects.toBeInstanceOf(UnsafeClaudePermissionModeError);
  });
});

/**
 * `checkClaudePermissionMode` itself, against real temp directories rather
 * than mocked `fs` calls — the two live-verified mechanisms it detects
 * (`permissions.defaultMode` and `autoMode.environment`) are both real,
 * shipped Claude Code settings-file shapes, worth pinning against the
 * actual file format rather than an idealized one.
 */
describe("checkClaudePermissionMode", () => {
  const tempDirs: string[] = [];

  function tempConfigDir(settings: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "anya-permission-mode-test-"));
    tempDirs.push(dir);
    if (settings !== undefined) {
      writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
    }
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is safe when there is no settings.json at all — a fresh account", () => {
    const dir = tempConfigDir(undefined);
    expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
  });

  it("is safe when settings.json has no permissions/autoMode keys", () => {
    const dir = tempConfigDir({});
    expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
  });

  it.each(["auto", "acceptEdits", "bypassPermissions"])(
    "is unsafe when permissions.defaultMode is %s",
    (mode) => {
      const dir = tempConfigDir({ permissions: { defaultMode: mode } });
      const result = checkClaudePermissionMode(dir);
      if (!result.unsafe) throw new Error("expected unsafe: true");
      expect(result.reason).toContain(mode);
    },
  );

  it.each(["default", "plan"])(
    "is safe when permissions.defaultMode is %s",
    (mode) => {
      const dir = tempConfigDir({ permissions: { defaultMode: mode } });
      expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
    },
  );

  it("is unsafe when autoMode.environment is a populated array — auto-mode-setup was run", () => {
    const dir = tempConfigDir({
      autoMode: { environment: ["### Org-wide", "some context line"] },
    });
    const result = checkClaudePermissionMode(dir);
    if (!result.unsafe) throw new Error("expected unsafe: true");
    expect(result.reason).toContain("autoMode.environment");
  });

  it("is safe when autoMode is present but environment is empty", () => {
    const dir = tempConfigDir({ autoMode: { environment: [] } });
    expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
  });

  it("is safe when autoMode.environment is absent entirely", () => {
    const dir = tempConfigDir({ autoMode: { allow: ["some rule"] } });
    expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
  });

  it("fails open (safe) on unparseable JSON, matching this codebase's config-read-blip posture", () => {
    const dir = mkdtempSync(join(tmpdir(), "anya-permission-mode-test-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "settings.json"), "{ not valid json");
    expect(checkClaudePermissionMode(dir)).toMatchObject({ unsafe: false });
  });
});
