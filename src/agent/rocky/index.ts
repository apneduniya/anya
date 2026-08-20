/**
 * Constructs the one `RockyProxy` instance the composition root passes
 * around as a dependency (`agents/conventions/typescript.md`: dependencies
 * are parameters, not module-level singletons imported wherever needed) —
 * mirrors how `db`/`clock`/`log` are threaded through this codebase.
 *
 * `claude-cli` + `claude` only, never `codex` (ADR 0010: Codex's session
 * protocol has no per-session `allowedTools`/`disallowedTools`/`mcpServers`
 * field, so this codebase's entire capability-gating model would silently
 * do nothing on it).
 *
 * **Provider selection, resolved once at boot, not hardcoded**: `claude-cli`
 * (rocky-proxy's own production path) if this device actually has a working
 * `claude` CLI session — checked via both `ClaudeCliProvider.isAvailable()`
 * (is the binary there at all) and `.auth.status()` (is it logged in), since
 * neither alone is sufficient — else the direct-API `claude` provider
 * if `ANTHROPIC_API_KEY` is configured, else a loud boot-time failure. A
 * *previous* version of this file hardcoded `DEFAULT_PROVIDER = "claude-cli"`
 * unconditionally — meaning a machine with no `claude` CLI installed at all
 * but a perfectly valid `ANTHROPIC_API_KEY` would still try to spawn a
 * nonexistent binary and fail, never falling back to the direct-API
 * provider that was sitting right there, registered, unused. Fixed by
 * resolving this once (an actual CLI-status check, not a guess) rather than
 * per-turn — checking on every message would mean spawning `claude auth
 * status` on every single reply, real and unnecessary overhead for
 * something that essentially never changes mid-process.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCliProvider,
  ClaudeProvider,
  resolveClaudeConfigDir,
  RockyProxy,
  type AgentSession,
  type ProviderId,
  type SessionHandlers,
  type SessionOptions,
} from "@rocky-proxy/sdk";
import type { Logger } from "../../lib/logger.js";

/**
 * The narrow shape `turn.ts` actually depends on — not the full `RockyProxy`
 * surface (auth, capabilities, provider listing, ...), so `fake/` can supply
 * a minimal test double without impersonating a class it doesn't need to be.
 * A real `RockyProxy` instance satisfies this structurally, no adapter shim
 * needed (`agents/conventions/vendor-adapters.md`: "Do NOT wrap
 * @rocky-proxy/sdk").
 */
export interface SessionFactory {
  createSession(
    id: ProviderId,
    options: SessionOptions,
    handlers?: SessionHandlers,
  ): Promise<AgentSession>;
}

export function createRockyProxy(): SessionFactory {
  return new RockyProxy([new ClaudeCliProvider(), new ClaudeProvider()]);
}

export class NoUsableClaudeProviderError extends Error {
  constructor() {
    super(
      "No usable Claude session for the main model: the `claude` CLI is either not installed or " +
        "not logged in (checked via `claude auth status`), and ANTHROPIC_API_KEY is not set either. " +
        "Fix one of the two — run `claude auth login` (or set ANTHROPIC_API_KEY), or install the " +
        "`claude` CLI — then restart.",
    );
    this.name = "NoUsableClaudeProviderError";
  }
}

/**
 * The Claude Code CLI's own "auto mode" (`permissions.defaultMode: "auto"`
 * — set via `/sandbox`'s Mode tab or written by hand, real setting, verified
 * live against CLI 2.1.235) resolves a tool call through its own internal
 * risk classifier **instead of** the `--permission-prompt-tool stdio` /
 * `canUseTool` round-trip this codebase's entire write-confirmation
 * architecture depends on. `acceptEdits` and `bypassPermissions` are the
 * same failure shape by construction — they exist specifically to skip
 * asking.
 *
 * **Found 2026-08-19, verified directly against the raw stream-json wire
 * protocol** (not inferred from docs): with a registered `canUseTool`
 * handler that unconditionally denies every call, both a real `Bash`
 * invocation and a real MCP tool call (a bespoke in-process test server, no
 * relation to any real Anya server) ran to completion with **zero**
 * `control_request` frames ever sent by the CLI — not merely answered
 * wrong, never asked at all. Reproduced with no sandbox settings present
 * either, ruling out the sandbox specifically as the cause: this is a
 * property of the ambient account's own `defaultMode`, independent of
 * `use_shell`/`exec-sandbox.ts` entirely. `ADR 0011 §5`'s
 * `pending_confirmations` gate — the mechanism a human's real "yes" in chat
 * is supposed to require before any write-classified tool call, `Bash`
 * included — never had a chance to run for either call, because the CLI
 * itself never told this codebase's own `PermissionHandler` a call was
 * being attempted.
 *
 * **Attempted and failed to override from a lower-precedence source**:
 * `--settings '{"permissions":{"defaultMode":"default"}}'` (this
 * codebase's own `providerOptions.settings`, and equally a bare CLI flag in
 * isolation) did not change the outcome when the ambient account's own
 * `~/.claude/settings.json` already said `"auto"` — matching the CLI's own
 * documented "a repo-level [or lower-precedence] setting cannot grant
 * `defaultMode: auto`... the ignored value would shadow your user-level
 * permission mode" framing, which reads as bidirectional in practice: the
 * account's own user-level setting won regardless of which direction a
 * lower-precedence source tried to move it. The only reliable lever found
 * is which *account* (which `CLAUDE_CONFIG_DIR`) a session actually
 * authenticates as — not a setting layered on top of it.
 *
 * This is exactly the scenario `ANYA_CLAUDE_CONFIG_DIR` already exists to
 * isolate Anya from (`agents/workflows/local-docker.md`'s reasoning: never
 * share an operator's personal Claude Code identity), but until now nothing
 * *verified* the identity actually in use — whichever one that resolves to,
 * set or not — has a safe permission mode. A deployment that leaves
 * `ANYA_CLAUDE_CONFIG_DIR` unset (this repo's own `.env`, right now) is
 * live-exposed to whatever the launching host's ambient account happens to
 * have configured; a deployment that sets it to a directory someone
 * previously ran `/sandbox`'s auto-allow setup against is exposed exactly
 * the same way.
 */
export class UnsafeClaudePermissionModeError extends Error {
  constructor(effectiveDir: string, reason: string) {
    super(
      `The Claude Code identity Anya would use (${effectiveDir}) ${reason}, ` +
        `which resolves tool calls through Claude Code's own internal ` +
        `classifier instead of asking this codebase's own write-confirmation ` +
        `gate — verified directly: a real Bash call and a real MCP tool call ` +
        `both ran with zero permission round-trip under this configuration. ` +
        `Refusing to use the claude-cli provider until this is fixed, rather ` +
        `than silently running with every write-confirmation check bypassed. ` +
        `Fix by removing permissions.defaultMode (or setting it to "default") ` +
        `and clearing the autoMode block from that directory's settings.json, ` +
        `or point ANYA_CLAUDE_CONFIG_DIR at a dedicated directory that has ` +
        `never had auto-allow/accept-edits/bypass-permissions/auto-mode-setup ` +
        `run against it — then restart.`,
    );
    this.name = "UnsafeClaudePermissionModeError";
  }
}

const UNSAFE_DEFAULT_MODES = new Set([
  "auto",
  "acceptEdits",
  "bypassPermissions",
]);

/**
 * Reads the settings.json for whichever Claude Code identity a session
 * would actually authenticate as — same precedence `withClaudeProfile`
 * already uses (`claudeConfigDir` override, then `resolveClaudeConfigDir`'s
 * own `CLAUDE_CONFIG_DIR`/claude-profiles resolution, then the CLI's own
 * hardcoded `~/.claude` default) — and reports whether it is configured to
 * skip this codebase's own permission round-trip.
 *
 * **Two independent mechanisms checked, found the hard way (2026-08-19).**
 * The first version of this check looked only at `permissions.defaultMode`
 * (`"auto"`/`"acceptEdits"`/`"bypassPermissions"`) — the CLI's older, simpler
 * toggle, confirmed present on one real profile on the machine this was
 * built on. That version reported a *different* real profile as safe (no
 * `defaultMode` key at all), yet a live raw-protocol trace against that
 * exact profile still showed the identical bypass — zero `control_request`
 * frames for a real `Bash` call. The actual cause on that profile is a
 * second, separate mechanism: a populated `autoMode.environment` array
 * (written by `/auto-mode-setup`), which enables the CLI's own classifier
 * independently of `permissions.defaultMode` ever being set at all — the
 * CLI's own settings-file validation (`jXa` in the shipped 2.1.235 bundle)
 * treats an empty `environment` array as "nothing to save," so a non-empty
 * one is the closest available signal for "auto mode has a real, saved
 * configuration here," not merely an inert leftover key. Both are checked;
 * either one present is enough to refuse.
 *
 * Fails open (`{ unsafe: false }`) on a missing or unparseable file: a
 * fresh account has no settings.json at all, and that fresh state is itself
 * the safe one (Claude Code's own docs treat "Manual mode" as the assumed
 * baseline, "auto mode" as something a person opts into). A corrupt file is
 * unusual enough that failing open here matches this codebase's existing
 * posture elsewhere (a config-read blip degrades gracefully rather than
 * blocking boot on a problem this check cannot actually diagnose).
 *
 * **Disclosed, not chased further**: this checks the two mechanisms found
 * and verified live. It cannot promise there is no third. If a future CLI
 * version adds another way to enable classifier-based auto-approval, this
 * check needs a matching update — the same disclosed-gap posture this
 * codebase already takes elsewhere rather than a claim of completeness this
 * investigation can't actually back.
 */
export type ClaudePermissionModeCheck =
  | { readonly unsafe: false; readonly effectiveDir: string }
  | {
      readonly unsafe: true;
      readonly effectiveDir: string;
      readonly reason: string;
    };

export function checkClaudePermissionMode(
  claudeConfigDir: string | null,
): ClaudePermissionModeCheck {
  const effectiveDir =
    claudeConfigDir ?? resolveClaudeConfigDir() ?? join(homedir(), ".claude");
  const settingsPath = join(effectiveDir, "settings.json");
  if (!existsSync(settingsPath)) return { unsafe: false, effectiveDir };
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      permissions?: { defaultMode?: string };
      autoMode?: { environment?: readonly string[] };
    };
    const mode = parsed.permissions?.defaultMode;
    if (mode !== undefined && UNSAFE_DEFAULT_MODES.has(mode)) {
      return {
        unsafe: true,
        effectiveDir,
        reason: `has permissions.defaultMode set to "${mode}"`,
      };
    }
    if ((parsed.autoMode?.environment?.length ?? 0) > 0) {
      return {
        unsafe: true,
        effectiveDir,
        reason:
          "has a configured autoMode.environment block (auto-mode-setup was run against it)",
      };
    }
    return { unsafe: false, effectiveDir };
  } catch {
    return { unsafe: false, effectiveDir };
  }
}

/**
 * The device-capability check: is there a `claude` binary on PATH, *and* does
 * it have a genuine CLI-side session — a real subscription/browser login,
 * specifically? Both halves are required, and the second cannot stand in for
 * the first.
 *
 * An earlier version asked only `auth.status()`, reasoning that it covers a
 * subscription login and an `ANTHROPIC_API_KEY` pickup alike. It does — but
 * `ClaudeCliAuthController.status()` answers the API-key case from
 * `process.env` *before it ever touches the binary*
 * (`vendor/rocky-proxy/claude-cli/src/auth.ts`: `if (this.apiKey) return
 * { authenticated: true, method: "apiKey" }`), and — the part that matters
 * here — it does this *unconditionally* whenever a key is configured,
 * regardless of whether a real subscription also exists underneath it.
 * Everything in this repo runs with `--env-file=.env`, so on any machine
 * with a key configured that probe returned `true` unconditionally — which
 * meant a machine with a valid key and no `claude` CLI installed still
 * resolved to `claude-cli` and failed to spawn on every turn, i.e. exactly
 * the bug this function was written to fix, and the `claude` fallback below
 * became unreachable code.
 *
 * **A second, related gap, found in code review 2026-08-15**: `turn.ts`'s
 * own fix for the API-key-billing incident (its `RunTurnDeps.provider` doc
 * comment has the full story) strips `ANTHROPIC_API_KEY` from every
 * `claude-cli` session's environment — correct when a real subscription
 * exists underneath, but if this function had picked `"claude-cli"` on the
 * strength of `method: "apiKey"` alone (no real subscription, just a key),
 * that strip would leave the session with *no* credential at all, and every
 * turn would fail authentication outright instead of using the direct
 * `"claude"` provider that exists precisely for this case. Closed by
 * temporarily clearing `process.env.ANTHROPIC_API_KEY` before constructing
 * the probe instance: `ClaudeCliAuthController`'s field initializer captures
 * this env var once, at construction, so a fresh instance built while it's
 * cleared is *forced* through the real `claude auth status --json` subprocess
 * check regardless of whether a key is configured in the surrounding
 * process — the only way to get a genuine, key-independent answer without a
 * second vendor patch reordering `status()`'s own check priority. Restored
 * immediately after construction (`finally`), before any `await`, so nothing
 * else observes the environment in its cleared state — safe here
 * specifically because this whole function runs once, synchronously
 * adjacent, at the very start of boot, before any other async work that
 * might read this same env var is scheduled.
 *
 * `isAvailable()` (`vendor/rocky-proxy/claude-cli/src/provider.ts`) is the
 * honest binary check — it runs `claude --version`. A `false` from either
 * half means "this path won't work", which is the right signal to fall back
 * on; an unusable CLI and a missing one are the same answer here.
 *
 * **A third gap, found live 2026-08-15**: this probe used to check
 * `auth.status()` against whatever `CLAUDE_CONFIG_DIR` the *launching shell*
 * happened to have (typically unset, so the OS default `~/.claude`) — a
 * completely different directory from the one a real turn actually
 * authenticates against (`turn.ts`'s `sessionEnv` sets
 * `CLAUDE_CONFIG_DIR: deps.claudeConfigDir`, i.e. `ANYA_CLAUDE_CONFIG_DIR`,
 * the dedicated profile `agents/workflows/local-docker.md` documents logging
 * in separately so Anya never shares the operator's own Claude Code
 * history). A machine where the operator's personal shell is logged in but
 * the dedicated `ANYA_CLAUDE_CONFIG_DIR` never had `claude auth login` run
 * against it therefore passed this probe, picked `claude-cli`, and then
 * failed every single real turn ("result ended with subtype=success" +
 * `isError: true`, $0 cost — the CLI's own stream-json reporting an
 * immediate auth failure oddly labeled `subtype: "success"`) — reproduced
 * end to end against a real deployment. Fixed by setting
 * `process.env.CLAUDE_CONFIG_DIR` for the duration of this probe (same
 * save/restore shape as `ANTHROPIC_API_KEY` below), so it checks the exact
 * directory a real session will use. Unlike the API key — captured once at
 * `ClaudeCliAuthController`'s field initializer, so restoring it right after
 * construction is enough — `CLAUDE_CONFIG_DIR` is read live, at call time,
 * inside `vendor/rocky-proxy/core/src/profile.ts`'s `withClaudeProfile`
 * (`base = process.env` by default), so it must stay set through both
 * awaited calls below and is only restored in the outer `finally`. Still
 * safe to hold set across those awaits for the same reason the API-key
 * clearing already relies on: this function runs once, synchronously
 * adjacent, at the very start of boot, with nothing else scheduled to
 * observe `process.env` in between.
 */
async function isClaudeCliUsable(
  log: Logger,
  claudeConfigDir: string | null,
): Promise<boolean> {
  const savedApiKey = process.env.ANTHROPIC_API_KEY;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.ANTHROPIC_API_KEY;
  // Greptile P1, found on the previous PR: only ever SET an override here,
  // never unset one. `claudeConfigDir` (ANYA_CLAUDE_CONFIG_DIR) null means
  // "no override" — turn.ts's own sessionEnv expresses that identically, by
  // simply omitting CLAUDE_CONFIG_DIR from the object it builds, which
  // leaves whatever the launching process already has in `process.env`
  // completely untouched. The removed `else { delete ... }` branch did not
  // mean the same thing: it actively *stripped* an inherited ambient
  // CLAUDE_CONFIG_DIR (e.g. a `claude-profiles`-style wrapper that exported
  // one for this whole process) for the duration of the probe only, so the
  // probe could check a different profile than every real turn actually
  // uses — a machine relying on an inherited, explicitly-set ambient value
  // (rather than the `withClaudeProfile` `.default`-file fallback this
  // deployment happens to use) would have hit exactly the mismatch this
  // function exists to close.
  if (claudeConfigDir) {
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  }
  let provider: ClaudeCliProvider;
  try {
    provider = new ClaudeCliProvider();
  } finally {
    if (savedApiKey !== undefined) process.env.ANTHROPIC_API_KEY = savedApiKey;
  }
  try {
    if (!(await provider.isAvailable())) {
      log.debug("agent: no `claude` binary on PATH");
      return false;
    }
    const status = await provider.auth.status();
    if (!status.authenticated) {
      log.debug(
        { detail: status.detail },
        "agent: `claude` binary present but not authenticated with a real subscription",
      );
    }
    return status.authenticated;
  } catch (err: unknown) {
    // Logged rather than swallowed: a bare `catch {}` here (the only one in
    // src/, and banned by agents/conventions/typescript.md) hid the actual
    // reason the CLI path was rejected, leaving "why did it pick the API
    // provider" undiagnosable.
    log.debug({ err }, "agent: claude CLI probe failed — treating as unusable");
    return false;
  } finally {
    if (savedConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  }
}

/**
 * Resolves which registered provider `runTurn` should actually request —
 * called once at boot (`src/index.ts` / `scripts/mock-whatsapp.ts`), the
 * result passed down as an ordinary dependency (`RunTurnDeps.provider`),
 * same as `mainModel`. Throws `NoUsableClaudeProviderError` rather than
 * letting the first real turn fail with an opaque spawn/auth error — a
 * fast, loud boot-time failure over a slow, confusing runtime one.
 */
export async function resolveDefaultProvider(
  anthropicApiKey: string,
  log: Logger,
  /** `config.model.claudeConfigDir` (`ANYA_CLAUDE_CONFIG_DIR`) — `null` means
   * no override, i.e. whatever `CLAUDE_CONFIG_DIR` the launching process
   * already has. Passed through to the default probe so boot-time
   * usability checking and a real turn's own session env
   * (`turn.ts`'s `sessionEnv`) always agree on which directory they mean. */
  claudeConfigDir: string | null,
  /** Overridable for tests only — the real probe shells out to the `claude`
   * binary, which a unit test can neither install nor log out of. Same
   * reasoning as `relevance.ts`'s `classify` seam: the decision logic here is
   * pure and worth testing without a real device. */
  probeClaudeCli: (log: Logger) => Promise<boolean> = (l) =>
    isClaudeCliUsable(l, claudeConfigDir),
  /** Overridable for tests only, same reasoning as `probeClaudeCli` — the
   * real check reads a real settings.json off disk. */
  checkPermissionMode: (
    dir: string | null,
  ) => ClaudePermissionModeCheck = checkClaudePermissionMode,
): Promise<ProviderId> {
  if (await probeClaudeCli(log)) {
    // A working, authenticated claude-cli session is necessary but not
    // sufficient: see `UnsafeClaudePermissionModeError`'s own doc comment
    // for why this codebase's entire write-confirmation gate can be
    // silently bypassed underneath a technically-working session. Checked
    // here, once, rather than per-turn, for the same reason `probeClaudeCli`
    // already is — this essentially never changes mid-process.
    const permissionCheck = checkPermissionMode(claudeConfigDir);
    if (permissionCheck.unsafe) {
      // Deliberately NOT a silent fallback to the direct-API provider, unlike
      // every other branch below — that would silently switch this turn's
      // billing from the subscription to metered API usage (the exact
      // incident `turn.ts`'s own `RunTurnDeps.provider` doc comment already
      // named once) as a side effect of a safety check nobody asked to
      // trade cost for. A misconfigured permission mode needs fixing, not
      // routing around.
      throw new UnsafeClaudePermissionModeError(
        permissionCheck.effectiveDir,
        permissionCheck.reason,
      );
    }
    log.info({ provider: "claude-cli" }, "agent: using the claude CLI session");
    return "claude-cli";
  }
  if (anthropicApiKey.length > 0) {
    log.warn(
      { provider: "claude" },
      "agent: no usable claude CLI session on this device — falling back to ANTHROPIC_API_KEY (direct API provider)",
    );
    return "claude";
  }
  throw new NoUsableClaudeProviderError();
}

// `resolveFallbackProvider` (plan 0005 Phase 8's mid-turn failover) was
// removed 2026-08-15: a spawned `claude-cli` subprocess inherits this
// process's full environment (`vendor/rocky-proxy/core/src/profile.ts`'s
// `withClaudeProfile`), including `ANTHROPIC_API_KEY` — and Claude Code
// itself silently authenticates via that key over the subscription
// whenever it's present. That meant `claude-cli` was never actually using
// the subscription at all as long as this fallback's own key existed to
// enable it, and every turn silently spent API credits instead, surfacing
// as a confusing billing failure on what was believed to be the
// subscription path. Retrying with the API-key provider on a failure only
// made this worse — a second charge against the same exhausted balance.
// See `turn.ts`'s own doc comment on `RunTurnDeps.provider` for the full
// incident writeup. Never fall back to a different billing path within a
// turn; report the failure once, cleanly.
