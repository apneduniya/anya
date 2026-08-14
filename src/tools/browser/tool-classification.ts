/**
 * Read/write classification for `tools/browser/server.ts`'s own tools —
 * with one real difference from every other classifier in this codebase
 * (`tools/memory/tool-classification.ts`, `tools/workspace/tool-
 * classification.ts`, etc.): classification here depends on **which scope's
 * profile is in use**, not on the tool name alone.
 *
 * This is a direct, deliberate translation of your own stated rule: a
 * private-scope profile is "more or less fine" — only a state-changing
 * action (`click`/`type_text`/`press_key`/`select_option`/
 * `clear_browser_session`) needs confirmation, the same read/write split
 * every other primitive here uses. A group-scope
 * profile gets a strictly higher bar: **every** action is confirmed,
 * including a bare `navigate`/`read_page`, because a shared, credential-
 * bearing browser session is a materially bigger blast radius than a
 * private one — "that is being shared with everyone."
 *
 * `organisers`/`internal` never arise here in practice — the browser
 * primitive has no cross-scope selector (unlike `tools/workspace/server.ts`,
 * deliberately, for v1: a group profile is always human-created, so there is
 * no natural "reach into a group's profile from a DM" case to support yet),
 * so the only scope kinds a turn's own ambient scope ever produces are
 * `private` (a DM) and `group` (a group chat) — see `workspace/scope.ts`'s
 * `ambientWorkspaceScope`. Both are covered explicitly rather than assuming
 * the switch is exhaustive by construction, so an actually-unreachable case
 * fails safe (write) rather than silently falling through.
 */
import type { ResourceScope } from "../../scope/types.js";

export type BrowserToolClassification = "read" | "write";

/**
 * Explicit read allowlist, `"write"` for everything else — matching
 * `tools/memory/tool-classification.ts`'s own documented lesson: a
 * write-list with reads as the fallback fails *open*, not closed, since an
 * unclassified name (a future tool nobody has reviewed yet) would silently
 * land in `preApprovedTools`. `screenshot`/`scroll`/`wait_for`/`go_back`
 * have no side effect on anything but the local viewport/history, the same
 * tier as `navigate`/`read_page`. `press_key` and `select_option` stay
 * gated — a key press routinely submits a form (Enter in a search box) and
 * a dropdown selection is exactly the kind of state change `click`/
 * `type_text` are already gated for, so treating them any differently
 * would just be a naming-based loophole around the same rule.
 */
const READ_TOOLS = new Set([
  "navigate",
  "read_page",
  "screenshot",
  "scroll",
  "wait_for",
  "go_back",
]);

export function classifyBrowserTool(
  toolName: string,
  scope: ResourceScope,
): BrowserToolClassification {
  // A group-scope profile gets every action confirmed, including a bare
  // read — "that is being shared with everyone" is a strictly higher bar
  // than the ordinary read/write split, per your own stated rule.
  if (scope.kind !== "private") return "write";
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
