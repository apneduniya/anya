/**
 * Where a scope's persistent browser profile lives — a reserved subdirectory
 * *inside* that scope's own filesystem workspace (plan 0005 Phase 5's own
 * design: the browser primitive gets no separate storage or access-control
 * table of its own; it reuses the workspace's scope isolation, quota, and
 * `canAccessWorkspace` entitlement check verbatim, the same way a shared
 * budget is the honest cost of sharing a workspace at all).
 *
 * `RESERVED_DIR_NAME` is exported so `tools/workspace/server.ts`'s own file
 * tools can refuse to expose it — without that, `list_files`/`read_file`/
 * `write_file` could read or tamper with raw Chromium profile internals
 * (cookies, local storage) through a completely different tool surface than
 * the one that's supposed to own them.
 */
import path from "node:path";
import type { ResourceScope } from "../../scope/types.js";
import { workspaceRoot } from "../../workspace/paths.js";

export const RESERVED_DIR_NAME = ".browser-profile";

export function browserProfileDir(
  workspaceBaseDir: string,
  scope: ResourceScope,
): string {
  return path.join(workspaceRoot(workspaceBaseDir, scope), RESERVED_DIR_NAME);
}
