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

export function classifyArchiveTool(
  _toolName: string,
): ArchiveToolClassification {
  return "read";
}
