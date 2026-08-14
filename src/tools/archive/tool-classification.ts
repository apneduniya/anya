/**
 * A single self-authored tool, always a read — searching produces no side
 * effect, so unlike `tools/memory/tool-classification.ts`'s `forget` there
 * is nothing here that ever needs the confirmation gate. Kept as its own
 * tiny classifier (returning a constant) rather than special-cased inline
 * in `permissions.ts`, so a future addition to this same server (e.g. the
 * chat archive plan's Phase 3 "send this attachment back," which *would*
 * be a real write) has an obvious place to land.
 */
export type ArchiveToolClassification = "read" | "write";

/**
 * Explicit read list, `"write"` for everything else — including any tool added
 * later without being classified here.
 *
 * This function used to `return "read"` unconditionally, with its own comment
 * anticipating that "send this attachment back" *"would* be a real write" and
 * would need "an obvious place to land". It landed, and nothing classified it:
 * `send_attachment` posts a stored file into a live WhatsApp chat and was being
 * pre-approved, so it ran with no confirmation. Sending someone's attachment
 * into a room is exactly the irreversible, other-people-affecting act the gate
 * exists for.
 */
const READ_TOOLS = new Set(["search_chat_history"]);

export function classifyArchiveTool(
  toolName: string,
): ArchiveToolClassification {
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
