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
 *
 * **A second, separate danger this module also has to close, found in
 * review 2026-08-14 and not previously handled anywhere**: the vendored
 * `claude-cli` transport spawns the CLI subprocess with `{...process.env,
 * ...SessionOptions.env}` (`vendor/rocky-proxy/core/src/profile.ts`'s
 * `withClaudeProfile`) — i.e. it inherits Anya's *entire* own environment by
 * default, not just whatever `SessionOptions.env` explicitly adds. Since
 * Anya's own process is launched with every real credential this deployment
 * holds (`DATABASE_URL`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, R2 keys, the
 * Pipedream client secret, `BROKER_ENCRYPTION_KEY` itself — the full list
 * `src/config/index.ts` reads), a `use_shell` turn's `Bash` tool could
 * simply run `env`/`printenv` and read every one of them in cleartext —
 * completely outside the mask mechanism above, which only ever intercepts
 * outbound HTTP(S) to a *named* host for a credential explicitly enrolled
 * via the broker. `AMBIENT_SECRET_ENV_VAR_NAMES` and
 * `stripAmbientSecretsFromEnv` below close this: every name this app's own
 * config schema reads is explicitly set to `undefined` in the env object
 * handed to the CLI subprocess, which Node's own `child_process.spawn`
 * treats as "omit this key from the child's environment" (verified
 * empirically — an explicit `undefined` value is not the same as leaving a
 * key absent from an object spread, and *does* suppress inheritance from
 * `base`). This still leaves the CLI's own operational needs untouched
 * (`PATH`, `HOME`, locale, version-manager variables, `CLAUDE_CONFIG_DIR`)
 * — only this app's own named secrets are stripped, a denylist rather than
 * an allowlist, so the CLI's own ability to actually run isn't put at risk
 * by a guessed-incomplete "safe" allowlist.
 */
import { resolve } from "node:path";
import type { Db } from "../db/index.js";
import {
  listShellEligibleCredentials,
  retrieveCredential,
} from "../broker/repository.js";
import type { ResourceScope } from "../scope/types.js";
import type { Logger } from "../lib/logger.js";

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

/**
 * Every environment variable name `src/config/index.ts` reads (verified
 * against that file and `.env.example` directly, not guessed) — the
 * complete set of this deployment's own real secrets/identifiers that must
 * never reach a `use_shell` turn's spawned CLI subprocess. Kept as one
 * explicit list rather than a pattern match (`/^ANYA_/`, say) so adding a
 * new config field is a visible decision about whether it belongs here, not
 * an accident of naming convention.
 */
const AMBIENT_SECRET_ENV_VAR_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DATABASE_URL",
  "BROKER_ENCRYPTION_KEY",
  "PIPEDREAM_CLIENT_ID",
  "PIPEDREAM_CLIENT_SECRET",
  "PIPEDREAM_PROJECT_ID",
  "PIPEDREAM_ENVIRONMENT",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_ENDPOINT",
  "WHATSAPP_PHONE_NUMBER",
  "WHATSAPP_GROUP_JID",
  "ANYA_ORGANISER_DM_JID",
  "ORGANIZATION_SLUG",
] as const;

/**
 * The secret-bearing paths inside the spawned CLI's own working directory,
 * denied for reads inside the sandbox (`sandbox.credentials.files`, `mode:
 * "deny"` — Claude Code's own purpose-built mechanism for exactly this,
 * schema verified 2026-08-19 against `code.claude.com/docs/en/sandboxing`,
 * requires CLI >= 2.1.187 and this deployment runs 2.1.235).
 *
 * **Why this is necessary and not belt-and-braces.** Stripping the env vars
 * above accomplishes very little on its own, and that was measured rather
 * than assumed (2026-08-19): the `claude-cli` provider passes no `cwd`, so
 * the subprocess inherits Anya's own working directory — this repository —
 * and a sandboxed command there could read `.env` outright (`test -r .env`
 * → readable, 160 lines). Removing `DATABASE_URL` from the environment is
 * pointless while the file it came from sits in the same directory, plainly
 * readable. The sandbox's default boundary is *cwd containment* (a write to
 * `/tmp` really is blocked, verified), which is a different property from
 * secret protection and was being relied on for both.
 *
 * Denying reads is deliberately preferred over relocating `cwd` to the
 * turn's own `src/workspace/` directory, which was the first fix considered
 * and is why this comment exists. Moving `cwd` genuinely closes the same
 * hole, but it also silently breaks Claude Code's project-scoped Agent
 * Skills discovery, which resolves from `cwd` — measured directly: asked
 * whether the repo's one real skill (`research-and-save`) was available, a
 * session in this repo answered YES and a session in any other directory
 * answered NO. It would also stop `CLAUDE.md`→`AGENTS.md` loading as a side
 * effect. Both are real, load-bearing behaviours to lose in exchange for a
 * protection this list provides directly.
 *
 * **`workspaceBaseDir`/`claudeConfigDir` are taken as real, resolved config
 * values, not hardcoded default literals — this was itself a bug in the
 * first version of this list** (found the same day, adversarial review of
 * the commit that introduced it): the workspace root
 * (`ANYA_WORKSPACE_ROOT_DIR`, default `.anya-workspaces`) was missing
 * entirely, and it is not a minor omission — it holds every scope's private
 * and group workspace files (`src/workspace/`) *and*, when
 * `ANYA_BROWSER_ENABLED=true`, each scope's real persistent Chromium profile
 * (`tools/browser/profile.ts`'s `.browser-profile`), which can hold live
 * authenticated session cookies for whatever a human logged into. A
 * `use_shell` holder in one scope reading another scope's workspace over a
 * raw filesystem path bypasses `scope/visible.ts`'s entire entitlement model
 * without needing to call any tool that model gates — and reading a
 * `.browser-profile` cookie is the same "account takeover, not merely a
 * leak" severity `.wa-session` below already gets. A second, narrower
 * version of the same mistake: hardcoding the *default* literal for
 * `.wa-session`/`.anya-claude-config` rather than each one's actual
 * configured value (`WHATSAPP_SESSION_DIR`/`ANYA_CLAUDE_CONFIG_DIR`) would
 * deny the wrong path — protecting nothing — the moment either is
 * reconfigured away from its default. `claudeConfigDir` is included only
 * when actually set (`turn.ts`'s `deps.claudeConfigDir`): unset means the
 * CLI resolves its own config location outside this repo, where this list
 * has no reason to reach.
 *
 * Paths are absolute, resolved from `process.cwd()` at call time (except
 * `claudeConfigDir`, which may already be absolute — `path.resolve` on an
 * already-absolute input returns it unchanged, so one call handles both),
 * because a relative path in a `--settings` payload does **not** resolve
 * against the project root — the docs are explicit that `.` resolves
 * relative to wherever the settings live, which for a CLI-flag payload is
 * not this repo.
 *
 * `.env.example` is deliberately absent: it carries no real values, and
 * denying it would only make a harmless file look dangerous.
 */
function secretBearingCwdPaths(paths: {
  readonly workspaceBaseDir: string;
  readonly whatsappSessionDir: string;
  readonly claudeConfigDir: string | null;
}): readonly string[] {
  return [
    /** Every secret this deployment has, in one file. */
    ".env",
    /** The dedicated SIM's live WhatsApp session — reading it is reading
     * Anya's own login, which is a full account takeover, not a leak. */
    paths.whatsappSessionDir,
    /** Every scope's private/group workspace files, and — when the browser
     * primitive is enabled — every scope's real, cookie-bearing browser
     * profile. See this function's own doc comment for why this is the
     * highest-severity path on this list, not the newest. */
    paths.workspaceBaseDir,
    ...(paths.claudeConfigDir !== null
      ? [
          /** The `claude-cli` provider's own credential directory (ADR
           * 0010's `ANYA_CLAUDE_CONFIG_DIR`), holding a real subscription
           * session — only when actually configured. */
          paths.claudeConfigDir,
        ]
      : []),
  ];
}

/**
 * An explicit `undefined` per name, meant to be spread into
 * `SessionOptions.env` — see this module's header comment for why that
 * suppresses inheritance from the CLI subprocess's otherwise-full copy of
 * Anya's own environment, rather than merely failing to add these names.
 */
function stripAmbientSecretsFromEnv(): Record<string, undefined> {
  const stripped: Record<string, undefined> = {};
  for (const name of AMBIENT_SECRET_ENV_VAR_NAMES) {
    stripped[name] = undefined;
  }
  return stripped;
}

export interface ExecSandboxConfig {
  /** Passed as `SessionOptions.providerOptions.settings` — see
   * `vendor/rocky-proxy/claude-cli/src/options.ts`'s `--settings` wiring. */
  readonly settings: Record<string, unknown>;
  /** Merged into `SessionOptions.env` alongside `CLAUDE_CONFIG_DIR` and
   * anything else `turn.ts` already sets. Carries two distinct kinds of
   * entry: real, masked broker-credential values (strings, scoped to this
   * one session, ADR 0011 §1), and explicit `undefined` entries stripping
   * this deployment's own ambient secrets out of the spawned CLI
   * subprocess's environment (see this module's header comment). */
  readonly env: Record<string, string | undefined>;
}

/**
 * `null` when there is nothing to mask — a turn with no shell-eligible
 * credentials still gets a real, enabled sandbox (via the caller's own
 * fixed base config), just with an empty `credentials.envVars` list, so
 * this only returns `null` if the caller should skip building sandbox
 * config for this turn at all (i.e., `use_shell` isn't held).
 */
export async function resolveExecSandbox(
  log: Logger,
  db: Db,
  encryptionKey: string,
  scope: ResourceScope,
  paths: {
    readonly workspaceBaseDir: string;
    readonly whatsappSessionDir: string;
    readonly claudeConfigDir: string | null;
  },
): Promise<ExecSandboxConfig> {
  const eligible =
    encryptionKey.length > 0
      ? await listShellEligibleCredentials(db, scope)
      : [];

  const envVars: {
    name: string;
    mode: string;
    injectHosts: readonly string[];
  }[] = [];
  // Ambient secrets stripped first, so a shell-eligible broker credential
  // below can still be set normally — the two lists don't overlap in
  // practice (broker credential names are operator-chosen account names,
  // never one of this app's own config keys), but ordering it this way
  // means a real, intended env var always wins over the blanket strip.
  const env: Record<string, string | undefined> = stripAmbientSecretsFromEnv();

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
    if (secret === null) {
      log.debug(
        { accountName: credential.accountName },
        "exec-sandbox: credential listed as shell-eligible but revoked before it could be masked in — skipping",
      );
      continue;
    }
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
        // Absolute, resolved now rather than baked in at module load, so a
        // process started from a different directory still denies its own
        // real files rather than a stale path that protects nothing.
        files: secretBearingCwdPaths(paths).map((relative) => ({
          path: resolve(process.cwd(), relative),
          mode: "deny",
        })),
      },
      // Required for `mode: "mask"` to ever substitute a real value back in
      // at all — the proxy must terminate TLS to see request contents.
      network: { tlsTerminate: {} },
    },
  };

  log.debug(
    { maskedCredentialCount: envVars.length },
    "exec-sandbox: built the use_shell sandbox config for this turn",
  );
  return { settings, env };
}

/**
 * The system-prompt carve-out that makes a `use_shell` turn actually *use*
 * the shell. Injected by `turn.ts` only for a turn that genuinely holds the
 * capability, alongside the sticker/retract/bubble instructions.
 *
 * **This closes plan 0005 Phase 4's one open exit criterion**, which had been
 * recorded since 2026-08-14 as "the model declines to ever attempt `Bash`
 * even though it is verifiably present and permitted — a model-behavior
 * question, not a wiring bug." That diagnosis was right, and the wiring was
 * never at fault: `resolveDisallowedBuiltinTools` really does remove `Bash`
 * from the deny list, `fullPermittedTools` really does include it, and the
 * CLI really does list it in the session's own tool array. The model simply
 * would not call it.
 *
 * Measured rather than reasoned about (2026-08-19, real `claude` CLI, real
 * persona system prompt, `uname -a` against this machine's known kernel
 * string so a fabricated answer could not pass):
 *
 * - Without this text: **0 of 6** trials called `Bash`. Identical across
 *   `--permission-mode default` and `bypassPermissions`, and identical with
 *   the sandbox settings attached, absent, or explicitly disabled — none of
 *   those three were the cause, each was ruled out by direct A/B.
 * - With this text: **4 of 4** trials called `Bash` and returned the real
 *   output.
 * - Negative case, capability marked `no`: **3 of 3** still refused, and
 *   none fabricated an answer — so this does not become a blanket "always
 *   run shell" instruction.
 *
 * Two things had to be said explicitly, and the wording is load-bearing for
 * both. Naming the *tool* (`Bash`) and asserting it genuinely works is what
 * overcomes the persona's own strong, correct-sounding prior that a WhatsApp
 * chapter assistant has no terminal — the generic
 * `buildCapabilitySummaryBlock` line ("run a real shell command: yes") is
 * not enough on its own, which is exactly the measurement above. And the
 * anti-fabrication sentence is not decoration: mid-investigation, on one of
 * the rare turns she did not refuse, she instead *claimed* a command had run
 * and reported plausible output for it, then correctly retracted it a turn
 * later ("that didn't actually come from a real run"). Silently inventing
 * command output is a worse failure than refusing, so it is forbidden here
 * in the same breath as the refusal is.
 */
export function buildShellInstruction(): string {
  return (
    'SHELL ACCESS: When the capability list in your prompt says "run a real ' +
    "shell command: yes\", you genuinely do have Claude Code's native Bash " +
    "tool available in this session, and it really works. If someone asks " +
    "you to run a command, call Bash and report its real output. Do NOT say " +
    "you have no shell, no terminal, or no access to the machine — that is " +
    "factually wrong when the list says yes, and it is the single most " +
    "common mistake made here. Never invent or guess what a command would " +
    "print: either run it and report the actual output verbatim, or say " +
    "plainly that the capability list says no."
  );
}
