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
import {
  ClaudeCliProvider,
  ClaudeProvider,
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
): Promise<ProviderId> {
  if (await probeClaudeCli(log)) {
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
