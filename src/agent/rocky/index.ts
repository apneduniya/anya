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
 * it have an authenticated session? Both halves are required, and the second
 * cannot stand in for the first.
 *
 * An earlier version asked only `auth.status()`, reasoning that it covers a
 * subscription login and an `ANTHROPIC_API_KEY` pickup alike. It does — but
 * `ClaudeCliAuthController.status()` answers the API-key case from
 * `process.env` *before it ever touches the binary*
 * (`vendor/rocky-proxy/claude-cli/src/auth.ts`: `if (this.apiKey) return
 * { authenticated: true }`). Everything in this repo runs with
 * `--env-file=.env`, so on any machine with a key configured that probe
 * returned `true` unconditionally — which meant a machine with a valid key
 * and no `claude` CLI installed still resolved to `claude-cli` and failed to
 * spawn on every turn, i.e. exactly the bug this function was written to fix,
 * and the `claude` fallback below became unreachable code.
 *
 * `isAvailable()` (`vendor/rocky-proxy/claude-cli/src/provider.ts`) is the
 * honest binary check — it runs `claude --version`. A `false` from either
 * half means "this path won't work", which is the right signal to fall back
 * on; an unusable CLI and a missing one are the same answer here.
 */
async function isClaudeCliUsable(log: Logger): Promise<boolean> {
  const provider = new ClaudeCliProvider();
  try {
    if (!(await provider.isAvailable())) {
      log.debug("agent: no `claude` binary on PATH");
      return false;
    }
    const status = await provider.auth.status();
    if (!status.authenticated) {
      log.debug(
        { detail: status.detail },
        "agent: `claude` binary present but not authenticated",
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
  /** Overridable for tests only — the real probe shells out to the `claude`
   * binary, which a unit test can neither install nor log out of. Same
   * reasoning as `relevance.ts`'s `classify` seam: the decision logic here is
   * pure and worth testing without a real device. */
  probeClaudeCli: (log: Logger) => Promise<boolean> = isClaudeCliUsable,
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
