/**
 * Builds the real, `--settings`-delivered Claude Code sandbox config for a
 * turn holding `use_shell` (plan 0005 Phase 4), plus the session-level
 * environment it masks against. Schema verified 2026-08-14 directly against
 * `code.claude.com/docs/en/sandboxing` — not assumed:
 *
 * ```json
 * {"sandbox": {"enabled": true, "credentials": {"envVars": [
 *   {"name": "...", "mode": "mask", "injectHosts": ["..."]}
 * ]}, "network": {"tlsTerminate": {}}}}
 * ```
 *
 * **Why this exists as its own module, not inline in `turn.ts`**: `Bash` is
 * a native CLI tool, not one of this codebase's own MCP servers — there is
 * no per-call hook (`agent/permissions.ts`'s handler only ever sees a tool
 * *name*, never lets Anya's code touch the command string or its result)
 * where a credential could be looked up and injected just for one
 * invocation. The mask config has to be built once, for the whole session,
 * naming every credential the asker might reach this turn — a real,
 * verified constraint of the mechanism itself (see `broker/repository.ts`'s
 * `listShellEligibleCredentials` doc comment), not a shortcut taken here.
 *
 * **What "mask" actually buys, stated precisely rather than oversold**:
 * `credentials.envVars[].mode: "mask"` replaces a *named* session
 * environment variable with a sentinel inside the sandboxed process; Claude
 * Code's own outbound proxy substitutes the real value back in only for
 * HTTP(S) requests to a declared `injectHosts` domain, and only because
 * `network.tlsTerminate` lets that proxy see request contents at all. A
 * sandboxed command talking a raw protocol (a direct Postgres connection,
 * for instance) never goes through this path and would see the sentinel,
 * not the secret — which is the *correct*, safe failure mode for a
 * credential scoped to specific hosts, not a gap.
 *
 * The real secret value still exists in Anya's own Node process's env for
 * this session (passed to the CLI subprocess via `SessionOptions.env`,
 * exactly where every other secret in this codebase already lives) — the
 * boundary this buys is "never visible to the sandboxed shell command
 * itself," not "never held in Anya's own process," which was never the
 * threat model ADR 0004 accepts (the host administrator can already read
 * that process's memory).
 */
import type { Db } from "../db/index.js";
import {
  listShellEligibleCredentials,
  retrieveCredential,
} from "../broker/repository.js";
import type { ResourceScope } from "../scope/types.js";

/** Deterministic, collision-resistant enough for this codebase's own scale
 * (one org's own named credentials, a handful at most) — not cryptographic,
 * just a valid POSIX env var name derived from an arbitrary account name. */
function envVarNameFor(accountName: string): string {
  const sanitized = accountName
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/^[0-9]/, "_$&");
  return `ANYA_BROKER_CRED_${sanitized}`;
}

export interface ExecSandboxConfig {
  /** Passed as `SessionOptions.providerOptions.settings` — see
   * `vendor/rocky-proxy/claude-cli/src/options.ts`'s `--settings` wiring. */
  readonly settings: Record<string, unknown>;
  /** Merged into `SessionOptions.env` alongside `CLAUDE_CONFIG_DIR` and
   * anything else `turn.ts` already sets — real secret values, scoped to
   * this one session (ADR 0011 §1: fresh per turn, never resumed), masked
   * away from the sandboxed process itself by `settings` above. */
  readonly env: Record<string, string>;
}

/**
 * `null` when there is nothing to mask — a turn with no shell-eligible
 * credentials still gets a real, enabled sandbox (via the caller's own
 * fixed base config), just with an empty `credentials.envVars` list, so
 * this only returns `null` if the caller should skip building sandbox
 * config for this turn at all (i.e., `use_shell` isn't held).
 */
export async function resolveExecSandbox(
  db: Db,
  encryptionKey: string,
  scope: ResourceScope,
): Promise<ExecSandboxConfig> {
  const eligible =
    encryptionKey.length > 0
      ? await listShellEligibleCredentials(db, scope)
      : [];

  const envVars: { name: string; mode: string; injectHosts: readonly string[] }[] = [];
  const env: Record<string, string> = {};

  for (const credential of eligible) {
    const secret = await retrieveCredential(
      db,
      encryptionKey,
      scope,
      credential.accountName,
    );
    // A credential can be revoked between listShellEligibleCredentials's
    // read and this decrypt (two separate statements) — skip it rather
    // than mask an env var that never gets set, which would otherwise
    // leave a dangling mask rule for a variable that doesn't exist.
    if (secret === null) continue;
    const envVarName = envVarNameFor(credential.accountName);
    env[envVarName] = secret;
    envVars.push({
      name: envVarName,
      mode: "mask",
      injectHosts: credential.allowedHosts,
    });
  }

  const settings: Record<string, unknown> = {
    sandbox: {
      enabled: true,
      // A misconfigured/unavailable sandbox on the host should refuse the
      // shell tool outright, never silently fall back to running the
      // command unsandboxed — the entire point of gating `use_shell` behind
      // a real sandbox is that "sandboxed" is the promise being made.
      failIfUnavailable: true,
      credentials: {
        envVars,
      },
      // Required for `mode: "mask"` to ever substitute a real value back in
      // at all — the proxy must terminate TLS to see request contents.
      network: { tlsTerminate: {} },
    },
  };

  return { settings, env };
}
