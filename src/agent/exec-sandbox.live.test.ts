/**
 * Proves `resolveExecSandbox` against a real Postgres with real `pgcrypto`
 * (the same broker `repository.live.test.ts` already exercises), verifying
 * the specific thing this module adds on top: a shell-eligible credential
 * becomes a real, decrypted env var plus a matching mask rule, a
 * non-eligible one (no `allowedHosts`) is excluded entirely, and a revoked
 * credential never appears even if it once had `allowedHosts` set.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { brokerCredentials, contacts } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import { storeCredential } from "../broker/repository.js";
import { resolveExecSandbox } from "./exec-sandbox.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;

const owner = toJid("919876500301@s.whatsapp.net");
const ENCRYPTION_KEY = `test-key-${randomUUID()}`;
const scope = { kind: "private" as const, ownerJid: owner };
const TEST_PATHS = {
  workspaceBaseDir: ".anya-workspaces",
  whatsappSessionDir: ".wa-session",
  claudeConfigDir: null,
};

function clockAt(date: Date) {
  return () => date;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: owner })
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  await handle.db
    .delete(brokerCredentials)
    .where(eq(brokerCredentials.scope, `private:${owner}`));
  await handle.db.delete(contacts).where(eq(contacts.jid, owner));
  await handle.close();
});

describe("resolveExecSandbox (live)", () => {
  it("a shell-eligible credential becomes a real env var plus a matching mask rule", async () => {
    const secret = `sk-shell-eligible-${randomUUID()}`;
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "eligible-account",
      secretValue: secret,
      createdByJid: owner,
      allowedHosts: ["api.example.com"],
    });

    const result = await resolveExecSandbox(
      log,
      handle.db,
      ENCRYPTION_KEY,
      scope,
      TEST_PATHS,
    );

    const envValues = Object.values(result.env);
    expect(envValues).toContain(secret);

    const settings = result.settings as {
      sandbox: {
        enabled: boolean;
        credentials: {
          envVars: {
            name: string;
            mode: string;
            injectHosts: readonly string[];
          }[];
        };
      };
    };
    expect(settings.sandbox.enabled).toBe(true);
    const matchingRule = settings.sandbox.credentials.envVars.find(
      (v) => result.env[v.name] === secret,
    );
    expect(matchingRule).toBeDefined();
    expect(matchingRule?.mode).toBe("mask");
    expect(matchingRule?.injectHosts).toEqual(["api.example.com"]);
  });

  it("a credential with no allowedHosts is never shell-eligible", async () => {
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "not-shell-eligible",
      secretValue: `sk-not-eligible-${randomUUID()}`,
      createdByJid: owner,
      // allowedHosts deliberately omitted
    });

    const result = await resolveExecSandbox(
      log,
      handle.db,
      ENCRYPTION_KEY,
      scope,
      TEST_PATHS,
    );
    const envNames = Object.keys(result.env);
    expect(envNames.some((n) => n.includes("NOT_SHELL_ELIGIBLE"))).toBe(false);
  });

  it("a revoked credential never appears, even though it once had allowedHosts", async () => {
    const { revokeCredential } = await import("../broker/repository.js");
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "revoked-account",
      secretValue: `sk-revoked-${randomUUID()}`,
      createdByJid: owner,
      allowedHosts: ["revoked.example.com"],
    });
    await revokeCredential(
      handle.db,
      clockAt(new Date()),
      scope,
      "revoked-account",
    );

    const result = await resolveExecSandbox(
      log,
      handle.db,
      ENCRYPTION_KEY,
      scope,
      TEST_PATHS,
    );
    const settings = result.settings as {
      sandbox: {
        credentials: { envVars: { injectHosts: readonly string[] }[] };
      };
    };
    const anyRevokedHost = settings.sandbox.credentials.envVars.some((v) =>
      v.injectHosts.includes("revoked.example.com"),
    );
    expect(anyRevokedHost).toBe(false);
  });

  it("an unconfigured broker (empty encryption key) still returns a real, enabled sandbox with no real credential to mask", async () => {
    const result = await resolveExecSandbox(
      log,
      handle.db,
      "",
      scope,
      TEST_PATHS,
    );
    // `env` is never literally empty any more — it always carries the
    // ambient-secret-stripping entries below — so this checks for the
    // absence of any real (string-valued) credential rather than a zero
    // key count.
    expect(Object.values(result.env).some((v) => typeof v === "string")).toBe(
      false,
    );
    const settings = result.settings as { sandbox: { enabled: boolean } };
    expect(settings.sandbox.enabled).toBe(true);
  });

  it("strips this deployment's own ambient secrets out of the session env, even with a real shell-eligible credential also present", async () => {
    await storeCredential(handle.db, clockAt(new Date()), ENCRYPTION_KEY, {
      scope,
      accountName: "ambient-strip-check",
      secretValue: `sk-ambient-${randomUUID()}`,
      createdByJid: owner,
      allowedHosts: ["api.example.com"],
    });

    const result = await resolveExecSandbox(
      log,
      handle.db,
      ENCRYPTION_KEY,
      scope,
      TEST_PATHS,
    );

    // Every one of this app's own real secret env vars must be explicitly
    // `undefined` in the returned env — this is what suppresses the CLI
    // subprocess's default inheritance of Anya's full process.env (verified
    // empirically: an explicit `undefined` value, not merely an absent key,
    // is required for Node's own env-merging to omit it from a spawned
    // child). A leftover `.env` value for any of these in a real deployment
    // must never reach a `use_shell` turn's `Bash` tool.
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "DATABASE_URL",
      "BROKER_ENCRYPTION_KEY",
      "PIPEDREAM_CLIENT_SECRET",
      "R2_SECRET_ACCESS_KEY",
    ]) {
      expect(name in result.env).toBe(true);
      expect(result.env[name]).toBeUndefined();
    }
  });

  /**
   * Regression test for a CONFIRMED bug found in adversarial review,
   * 2026-08-19: the workspace root was missing from the sandbox's file-deny
   * list entirely — the highest-severity omission on that list, since it
   * holds every scope's private/group workspace files and, when the browser
   * primitive is enabled, a live cookie-bearing browser profile per scope.
   */
  it("denies the workspace root, the WhatsApp session dir, and (when set) the claude config dir — never a stale default literal", async () => {
    const result = await resolveExecSandbox(log, handle.db, "", scope, {
      workspaceBaseDir: "custom-workspaces",
      whatsappSessionDir: "custom-wa-session",
      claudeConfigDir: "/absolute/custom-claude-config",
    });
    const settings = result.settings as {
      sandbox: { credentials: { files: { path: string; mode: string }[] } };
    };
    const deniedPaths = settings.sandbox.credentials.files
      .filter((f) => f.mode === "deny")
      .map((f) => f.path);

    expect(deniedPaths.some((p) => p.endsWith("custom-workspaces"))).toBe(true);
    expect(deniedPaths.some((p) => p.endsWith("custom-wa-session"))).toBe(true);
    expect(deniedPaths).toContain("/absolute/custom-claude-config");
    // The stale default literals from before this fix must NOT appear —
    // proving the deny list tracks the real configured value, not a
    // hardcoded ".anya-workspaces"/".wa-session" that would silently
    // protect nothing once either is reconfigured.
    expect(deniedPaths.some((p) => p.endsWith(".anya-workspaces"))).toBe(false);
    expect(deniedPaths.some((p) => p.endsWith(".wa-session"))).toBe(false);
  });

  it("omits claudeConfigDir from the deny list when unset, rather than guessing a path", async () => {
    const result = await resolveExecSandbox(log, handle.db, "", scope, {
      workspaceBaseDir: ".anya-workspaces",
      whatsappSessionDir: ".wa-session",
      claudeConfigDir: null,
    });
    const settings = result.settings as {
      sandbox: { credentials: { files: { path: string; mode: string }[] } };
    };
    expect(settings.sandbox.credentials.files).toHaveLength(3);
  });
});
