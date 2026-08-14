/**
 * Read/write classification for `tools/workspace/server.ts`'s own tools —
 * the same job every self-authored server's classifier does
 * (`tools/memory/tool-classification.ts`, `tools/connections/tool-
 * classification.ts`). A fixed, hand-reviewed set: this server's tool list
 * is defined in this codebase, so there is nothing to discover or cache.
 *
 * `list_files`/`read_file` are reads. `write_file`/`delete_file` are
 * `"write"` — mutating and, per ADR 0011 §4's default for anything that
 * touches more than the caller's own conversational turn, gated behind the
 * same confirmation flow every other write here goes through. Deliberately
 * **no** content-based check of any kind on `write_file` — see plan 0005's
 * corrected FS5: a credential-shaped value written to a file gets no
 * different treatment than any other content, matching `memory/extract.ts`
 * now that its own extraction guard was removed end-to-end (2026-08-13,
 * commit `37165b6`). The workspace's actual protection is scope isolation,
 * enforced at read/write time by `access.ts`/`store.ts`, not content
 * inspection.
 */
export type WorkspaceToolClassification = "read" | "write";

const READ_TOOLS = new Set(["list_files", "read_file"]);

export function classifyWorkspaceTool(
  toolName: string,
): WorkspaceToolClassification {
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
