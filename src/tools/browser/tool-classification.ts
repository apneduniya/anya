/**
 * Read/write classification for `tools/browser/server.ts`'s own tools —
 * with one real difference from every other classifier in this codebase
 * (`tools/memory/tool-classification.ts`, `tools/workspace/tool-
 * classification.ts`, etc.): classification here depends on **which scope's
 * profile is in use**, not on the tool name alone.
 *
 * This is a direct, deliberate translation of your own stated rule: a
 * private-scope profile is "more or less fine" — only a state-changing
 * action (`click`/`type_text`/`press_key`/`select_option`/`upload_file`/
 * `new_tab`/`close_tab`/`clear_browser_session`) needs confirmation, the
 * same read/write split every other primitive here uses. A group-scope
 * profile gets a strictly higher bar: **every** action is confirmed,
 * including a bare `navigate`/`read_page`, because a shared, credential-
 * bearing browser session is a materially bigger blast radius than a
 * private one — "that is being shared with everyone."
 *
 * **`evaluate_js` is the one exception to the scope-dependent split above,
 * and it is unconditional `"write"` in every scope, private included.**
 * Arbitrary JS is not "one more browsing action" the ordinary read/write
 * line can sort — it can do anything every other tool does and more (read
 * hidden state, submit forms, navigate, exfiltrate page content), so it
 * gets the strictest gate this codebase has, always, never softened by
 * scope the way `navigate`/`read_page` are.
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
 * land in `preApprovedTools`. `screenshot`/`scroll`/`wait_for`/`go_back`/
 * `go_forward`/`hover`/`list_tabs`/`switch_tab` have no side effect on
 * anything but the local viewport/history/which-tab-is-active, the same
 * tier as `navigate`/`read_page`. `press_key`/`select_option`/`upload_file`/
 * `new_tab`/`close_tab` stay gated — a key press routinely submits a form
 * (Enter in a search box), a dropdown selection or a file upload is exactly
 * the kind of state change `click`/`type_text` are already gated for, and
 * opening/closing a tab is a real, lasting resource change, not a passive
 * view of one. `evaluate_js` is never in this list — see this file's own
 * header on why it is unconditional `"write"` regardless of scope.
 */
const READ_TOOLS = new Set([
  "navigate",
  "read_page",
  "screenshot",
  "scroll",
  "wait_for",
  "go_back",
  "go_forward",
  "hover",
  "list_tabs",
  "switch_tab",
]);

export function classifyBrowserTool(
  toolName: string,
  scope: ResourceScope,
): BrowserToolClassification {
  // Unconditional, checked before the scope split below — see this file's
  // header note.
  if (toolName === "evaluate_js") return "write";
  // A group-scope profile gets every action confirmed, including a bare
  // read — "that is being shared with everyone" is a strictly higher bar
  // than the ordinary read/write split, per your own stated rule.
  if (scope.kind !== "private") return "write";
  return READ_TOOLS.has(toolName) ? "read" : "write";
}
