/**
 * A single self-authored tool, always a read — `recall` never writes
 * anything, only searches. Kept as its own tiny classifier rather than
 * special-cased inline in `permissions.ts`, matching every other
 * self-authored server here — see `tools/archive/tool-classification.ts`'s
 * own doc comment for why a "this server has always been read-only" file
 * still exists rather than being assumed: a later addition to this server
 * that *is* a write (nothing planned, but nothing rules it out either)
 * needs an obvious, already-established place to be classified explicitly.
 */
export type RecallToolClassification = "read" | "write";

const READ_TOOLS = new Set(["recall"]);

export function classifyRecallTool(toolName: string): RecallToolClassification {
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
