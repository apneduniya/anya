/**
 * Read/write classification for `tools/automations/server.ts` (the
 * chat-facing automation-management tools) and `output-server.ts` (the
 * single tool mounted *inside* an automation's own firing).
 */

export type AutomationsToolClassification = "read" | "write" | "immediate";

/**
 * `list_automations` only ever reads. `create_automation`/`revoke_automation`
 * both change what will happen in the future without anyone watching it
 * happen, so they stay write-classified and gated — the one and only
 * confirmation point in this whole feature (`db/schema.ts`'s `automations`
 * header note on why that single gate has to hold).
 */
export function classifyAutomationsTool(
  toolName: string,
): AutomationsToolClassification {
  return toolName === "list_automations" ? "read" : "write";
}

/**
 * `create_document` — the one tool mounted inside an automation's own
 * firing — is deliberately `"immediate"`: mutating, but ungated, the same
 * classification `tools/memory/tool-classification.ts` already uses for
 * the identical reason (delay would be the harm, and here there is nobody
 * to ask). The automation's own creation was the confirmation; a firing
 * re-asking would defeat the entire feature (`automations` table's header
 * note — "automation should run by its own").
 */
export function classifyAutomationOutputTool(
  _toolName: string,
): AutomationsToolClassification {
  return "immediate";
}
