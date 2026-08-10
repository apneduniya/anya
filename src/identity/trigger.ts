/**
 * The trigger gate: is Anya addressed at all? (docs/architecture.md §5 step 2,
 * agents/architecture/permissions-and-intents.md's flow step 1.)
 *
 * This is the primary cost control (AGENTS.md rule 6) — a session must never
 * open for a message nobody addressed to Anya. It is deliberately the
 * cheapest possible check: two booleans transport already computed
 * (`isMentioned`, `isCommand`), no string matching here at all. zaileys
 * itself does the prefix matching, configured via `commandPrefix`
 * (src/config/index.ts, src/transport/zaileys/client.ts) — this function
 * only reads the result.
 */
import type { InboundMessage } from "../transport/types.js";

export function isTriggered(message: InboundMessage): boolean {
  return message.isMentioned || message.isCommand;
}
