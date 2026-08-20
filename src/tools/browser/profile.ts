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
 *
 * `touchesReservedProfilePath` lives here too, not duplicated per caller,
 * after a real gap found in review (Greptile, 2026-08-14): the predicate
 * used to exist only inside `tools/workspace/server.ts`, built against the
 * threat model "protect the browser profile *from the workspace tools*" —
 * but `tools/browser/server.ts`'s own `upload_file` tool reads a caller-
 * supplied `workspacePath` through the same raw `WorkspaceStore.get` with no
 * guard of its own at all, so a path like `.browser-profile/Default/Cookies`
 * sailed straight through and uploaded the live session's real cookies to
 * whatever page was open — the exact cross-primitive leak this reserved
 * path exists to prevent, just via a different tool surface than the one
 * the original guard was built to cover. One shared function, used by both
 * servers, closes this for good rather than leaving a second copy to drift
 * out of sync with the first (as it already had).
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

/**
 * `true` when `relativePath` — a caller-supplied, untrusted workspace path —
 * targets the reserved browser-profile subdirectory, at any depth.
 *
 * `path.normalize` first, not a raw first-segment check: `./.browser-profile
 * /Cookies` (first segment `"."`) and `x/../.browser-profile/Cookies` (first
 * segment `"x"`) both bypass a check that only looks at the raw first
 * segment, while still resolving inside `.browser-profile` once
 * `resolveWithinWorkspace`/`realpath` process them — a real, confirmed
 * bypass found in review 2026-08-14. Normalizing collapses both down to
 * `.browser-profile/...` before the segment check ever runs. Assumes a
 * case-sensitive filesystem, matching this codebase's real deployment target
 * (Linux, ADR 0003/0004) — not exhaustive against a case-insensitive one
 * (e.g. local macOS dev), a narrower, disclosed gap rather than an attempt
 * to solve every filesystem's own rules.
 */
export function touchesReservedProfilePath(relativePath: string): boolean {
  const normalized = path.normalize(relativePath).replace(/\\/g, "/");
  const first = normalized
    .split("/")
    .filter((segment) => segment.length > 0)[0];
  return first === RESERVED_DIR_NAME;
}
