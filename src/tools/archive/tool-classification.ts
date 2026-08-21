/**
 * A single self-authored tool today (`send_attachment`), always a write —
 * `search_chat_history`, this server's own read tool, moved to
 * `tools/recall/server.ts`'s consolidated `recall` (2026-08-21). Kept as
 * its own tiny classifier (returning a constant) rather than special-cased
 * inline in `permissions.ts`, matching every other self-authored server
 * here.
 */
export type ArchiveToolClassification = "read" | "write";

/**
 * Explicit read list, `"write"` for everything else — including any tool added
 * later without being classified here.
 *
 * Deliberately empty rather than deleted: this function used to `return
 * "read"` unconditionally, with its own comment anticipating that "send
 * this attachment back" *"would* be a real write" and would need "an
 * obvious place to land". It landed, and nothing classified it:
 * `send_attachment` posts a stored file into a live WhatsApp chat and was
 * being pre-approved, so it ran with no confirmation. Sending someone's
 * attachment into a room is exactly the irreversible, other-people-
 * affecting act the gate exists for — the empty set here, not a bare
 * `"write"` return, is what makes a future read tool land safely by
 * default instead of repeating that exact mistake.
 */
const READ_TOOLS = new Set<string>([]);

export function classifyArchiveTool(toolName: string): ArchiveToolClassification {
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
