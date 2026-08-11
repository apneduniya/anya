/**
 * The port `src/index.ts` calls into — deliberately narrower than
 * rocky-proxy's own `AgentSession`, so the trigger-gate/composition-root
 * code depends on a small, stable shape rather than the full rocky-proxy
 * surface (`agents/conventions/vendor-adapters.md`'s "the adapter owns the
 * parse" idea, applied to a session instead of a vendor response).
 */
import type { CapabilityKey } from "../identity/capabilities.js";
import type { Jid } from "../transport/types.js";

export interface AgentTurnInput {
  readonly senderJid: Jid;
  readonly chatId: Jid;
  readonly text: string;
  readonly capabilities: ReadonlySet<CapabilityKey>;
}

export interface AgentTurnResult {
  /** The text to send back, or null if the turn produced nothing to say
   * (e.g. every event was a tool call with no closing text — treated as a
   * real, loggable case, not an error). */
  readonly replyText: string | null;
  readonly isError: boolean;
}
