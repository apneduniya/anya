/**
 * Constructs the one `RockyProxy` instance the composition root passes
 * around as a dependency (`agents/conventions/typescript.md`: dependencies
 * are parameters, not module-level singletons imported wherever needed) —
 * mirrors how `db`/`clock`/`log` are threaded through this codebase.
 *
 * `claude-cli` + `claude` only, never `codex` (ADR 0010: Codex's session
 * protocol has no per-session `allowedTools`/`disallowedTools`/`mcpServers`
 * field, so this codebase's entire capability-gating model would silently
 * do nothing on it). `claude-cli` is rocky-proxy's own production path —
 * its `claude` SDK adapter is commented "not routed in prod" in its own
 * source; `claude` is kept registered for parity, never selected by
 * `DEFAULT_PROVIDER`.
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

export const DEFAULT_PROVIDER: ProviderId = "claude-cli";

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
