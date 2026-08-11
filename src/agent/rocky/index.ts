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
 * `claude` CLI session — checked via `ClaudeCliProvider.auth.status()`, not
 * assumed from "the binary exists" — else the direct-API `claude` provider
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
 * The device-capability check itself: does `ClaudeCliProvider`'s own auth
 * controller report an authenticated session? That covers *both* a real
 * subscription login *and* the CLI picking up `ANTHROPIC_API_KEY` itself
 * (`vendor/rocky-proxy/claude-cli/src/auth.ts`'s `ClaudeCliAuthController`
 * already checks its own env var first) — status() returning
 * `authenticated: false` genuinely means "this path won't work," not just
 * "no subscription," so a `false` here is the right signal to fall back on.
 * Any thrown error (binary missing entirely, etc.) is treated the same as
 * `authenticated: false` — a device without the CLI at all must fall back
 * to the API-key path exactly like one with the CLI present but logged out.
 */
async function isClaudeCliUsable(): Promise<boolean> {
  try {
    const status = await new ClaudeCliProvider().auth.status();
    return status.authenticated;
  } catch {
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
): Promise<ProviderId> {
  if (await isClaudeCliUsable()) {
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
