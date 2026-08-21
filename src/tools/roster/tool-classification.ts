/** A single self-authored tool, always a read — `roster` only counts and
 * lists, it never mutates a group or a role grant. Same reasoning as
 * `tools/recall/tool-classification.ts` for keeping this its own tiny
 * classifier rather than an inline special case. */
export type RosterToolClassification = "read" | "write";

const READ_TOOLS = new Set(["roster"]);

export function classifyRosterTool(toolName: string): RosterToolClassification {
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
