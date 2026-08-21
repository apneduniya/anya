/**
 * ADR 0011 §3: the resolved `CapabilityKey` set becomes a session's tool
 * surface, in three independent layers — this module is layers 1 and 2.
 * Layer 3 (`PermissionHandler`, the confirmation gate) is `permissions.ts`.
 *
 * Pure given its inputs — no DB, no I/O — so it's tested directly rather
 * than only indirectly through a full session construction.
 *
 * **Deliberately vendor-agnostic (plan 0005 Phase 6, PR1).** This module
 * used to import Pipedream-specific functions directly
 * (`classifyPipedreamTool`, `resolveConnectionScope`,
 * `buildPipedreamMcpServerConfig`) to compute a turn's third-party tool
 * surface — exactly the "vendor type crosses a module boundary" rule 11
 * exists to prevent. That logic moved to `tools/pipedream/account-source.ts`,
 * behind the new `McpAccountSource` port (`tools/accounts/types.ts`); this
 * file only keeps the low-level, non-business-logic bits every Pipedream
 * server name still needs to be *recognised* by (`PIPEDREAM_SERVER_PREFIX`,
 * `connectionIdFromServerName`) — pure string-pattern matching, not a
 * decision about credentials, scope, or classification.
 */
import { ARCHIVE_MCP_SERVER_NAME, ARCHIVE_TOOL_NAMES } from "../tools/archive/server.js";
import { MEMORY_MCP_SERVER_NAME, MEMORY_TOOL_NAMES } from "../tools/memory/server.js";
import { RECALL_MCP_SERVER_NAME, RECALL_TOOL_NAMES } from "../tools/recall/server.js";
import { ROSTER_MCP_SERVER_NAME, ROSTER_TOOL_NAMES } from "../tools/roster/server.js";
import { ROLES_MCP_SERVER_NAME, ROLES_TOOL_NAMES } from "../tools/roles/server.js";
import {
  CONNECTIONS_MCP_SERVER_NAME,
  CONNECTIONS_TOOL_NAMES,
} from "../tools/connections/server.js";
import {
  AUTOMATIONS_MCP_SERVER_NAME,
  AUTOMATIONS_TOOL_NAMES,
} from "../tools/automations/server.js";
import {
  AUTOMATION_OUTPUT_MCP_SERVER_NAME,
  AUTOMATION_OUTPUT_TOOL_NAMES,
} from "../tools/automations/output-server.js";
import { WORKSPACE_MCP_SERVER_NAME, WORKSPACE_TOOL_NAMES } from "../tools/workspace/server.js";
import { BROWSER_MCP_SERVER_NAME, BROWSER_TOOL_NAMES } from "../tools/browser/server.js";
import { connectionIdFromServerName, PIPEDREAM_SERVER_PREFIX } from "../tools/pipedream/index.js";
export type { SessionToolConfig } from "../tools/accounts/types.js";

/** The MCP servers this codebase can construct a session with whose *name* is
 * known at compile time — Pipedream servers are runtime data (one per
 * connection) and are recognised by {@link PIPEDREAM_SERVER_PREFIX} instead,
 * never added to this list. */
const KNOWN_MCP_SERVER_NAMES = [
  MEMORY_MCP_SERVER_NAME,
  ARCHIVE_MCP_SERVER_NAME,
  RECALL_MCP_SERVER_NAME,
  ROSTER_MCP_SERVER_NAME,
  ROLES_MCP_SERVER_NAME,
  CONNECTIONS_MCP_SERVER_NAME,
  AUTOMATIONS_MCP_SERVER_NAME,
  AUTOMATION_OUTPUT_MCP_SERVER_NAME,
  WORKSPACE_MCP_SERVER_NAME,
  BROWSER_MCP_SERVER_NAME,
] as const;

export {
  MEMORY_TOOL_NAMES,
  ARCHIVE_TOOL_NAMES,
  RECALL_TOOL_NAMES,
  ROSTER_TOOL_NAMES,
  ROLES_TOOL_NAMES,
  CONNECTIONS_TOOL_NAMES,
  AUTOMATIONS_TOOL_NAMES,
  AUTOMATION_OUTPUT_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
};

/**
 * The Claude CLI's built-in tools, denied by bare name so they are removed from
 * the model's context entirely.
 *
 * Anya reaches every capability she has through MCP (ADR 0011 §3), so not one of
 * these is ever wanted — and the alternative to naming them is worse than it
 * looks. Rocky has no session-level tool restriction: `core/src/options.ts`'s
 * `tools` field belongs to a *subagent definition*, and `claude-cli` never
 * passes `--tools`. So without this, `Bash`, `Write` and `Edit` are live in every
 * session on the deployment host, stopped by exactly one thing — a single deny
 * in `permissions.ts`.
 *
 * Bare names, deliberately: per the CLI reference, a bare name in
 * `--disallowedTools` "removes the matching tools from Claude's context", where a
 * scoped rule like `Bash(rm *)` would leave the tool available and filter calls.
 * Removal is what's wanted; a tool she cannot see is one she cannot be talked
 * into trying.
 *
 * **This list is defence in depth, never the boundary.** It is transcribed from
 * Claude Code's own docs and will go stale the moment a release adds a tool, so
 * it must not be what makes the system safe. The boundary stays
 * `permissions.ts`'s deny for any name absent from `permittedTools`, which covers
 * a tool that does not exist yet precisely because it enumerates nothing.
 *
 * **Refreshed 2026-08-14** against a real, currently-installed `claude` CLI's
 * own system-prompt tool list, after `"Task"` was found stale — Claude Code
 * renamed that tool to `"Agent"` at some point, which had silently made the
 * old entry inert. Kept `"Task"` alongside `"Agent"` (a name that no longer
 * exists is a harmless no-op here) and added every other built-in and
 * deferred tool observed on that install, **except `"Skill"`** — Phase 6's
 * own skills loader (`agents/…`, `.claude/skills/`) depends on the model
 * being able to call it, so blocking it here would silently defeat the
 * feature it was added alongside. Safe to leave callable: a skill body is
 * prose, same as a memory or the persona file (core rule 8, and SK3 in plan
 * 0005's own risk table) — it cannot itself grant a capability, since actual
 * tool access is still gated by `permittedTools`/`permissions.ts` regardless
 * of what a skill's text suggests. Same staleness risk applies to the rest
 * of this list — it is a point-in-time transcription, not a generated one.
 */
export const DENIED_BUILTIN_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "AskUserQuestion",
  "ListAgents",
  "SendMessage",
  "ReportFindings",
  "ScheduleWakeup",
  "ToolSearch",
  "Workflow",
  "Artifact",
  "ShareOnboardingGuide",
  "CronCreate",
  "CronDelete",
  "CronList",
  "DesignSync",
  "EndConversation",
  "EnterPlanMode",
  "ExitPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "ListMcpResourcesTool",
  "Monitor",
  "PushNotification",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
] as const;

/**
 * `DENIED_BUILTIN_TOOLS` minus `"Bash"` when the resolved turn holds
 * `use_shell` (plan 0005 Phase 4) — the one built-in this codebase ever
 * re-enables, and only per-turn, never globally. Every other entry in the
 * list stays blocked regardless: `use_shell` is deliberately narrow (real
 * shell access, sandboxed and confirmation-gated), not a general
 * "trust this session with every native tool" switch.
 *
 * `automation-turn.ts` never calls this — an unattended firing has no human
 * present to confirm a shell command, so it keeps the full, unmodified
 * `DENIED_BUILTIN_TOOLS` list regardless of what capability its owner holds
 * in a real chat turn (same "narrow, fixed tool surface" design every other
 * automation-firing capability already follows).
 */
export function resolveDisallowedBuiltinTools(hasShellCapability: boolean): readonly string[] {
  if (!hasShellCapability) return DENIED_BUILTIN_TOOLS;
  return DENIED_BUILTIN_TOOLS.filter((name) => name !== "Bash");
}

/** The Agent SDK / Claude CLI convention for an MCP-server tool name in
 * `allowedTools`/`disallowedTools` — verified against Claude Code's own
 * docs, not assumed: `mcp__<server-name>__<tool-name>`. Distinct from the
 * `ServerName:tool_name` format the direct Messages API/Agent Skills use —
 * this one applies because `claude-cli` shells out to the `claude` CLI
 * binary, not the raw API. Exported so `turn.ts` can qualify the memory
 * server's tool names the same way, after it's actually started one. */
export function qualifyMcpTool(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

/** Which known server a qualified tool name belongs to, or `null` if it
 * doesn't match any of `KNOWN_MCP_SERVER_NAMES` and isn't a Pipedream server
 * either — `permissions.ts` uses this to pick the right classifier. Pipedream
 * servers are recognised by prefix, since their names are per-connection
 * runtime data rather than a fixed compile-time list. */
export function mcpServerNameOf(qualifiedName: string): string | null {
  for (const serverName of KNOWN_MCP_SERVER_NAMES) {
    if (qualifiedName.startsWith(`mcp__${serverName}__`)) return serverName;
  }
  const withoutPrefix = qualifiedName.startsWith("mcp__")
    ? qualifiedName.slice("mcp__".length)
    : null;
  if (withoutPrefix?.startsWith(PIPEDREAM_SERVER_PREFIX)) {
    // The server name itself may contain `__` (a connection id is a uuid,
    // hex + hyphens, so it never does today, but this does not rely on
    // that): find the *last* `__` separating the server name from the tool
    // name, matching how `qualifyMcpTool` constructs it.
    const separator = withoutPrefix.lastIndexOf("__");
    if (separator > 0) return withoutPrefix.slice(0, separator);
  }
  return null;
}

/** The Pipedream connection id embedded in a qualified tool name's server
 * portion, or `null` if the tool did not come from a Pipedream server —
 * `permissions.ts` needs this to look up which app (and therefore which
 * cached classification) a Pipedream tool call belongs to, since a
 * connection's server name carries no app slug directly. */
export function pipedreamConnectionIdOf(qualifiedName: string): string | null {
  const serverName = mcpServerNameOf(qualifiedName);
  if (serverName === null) return null;
  return connectionIdFromServerName(serverName);
}

/** The bare tool name a `PermissionRequest.toolName` arrives as, stripped of
 * whichever known server's `mcp__<server>__` qualifier it actually carries —
 * generalized beyond Notion once a second self-authored server
 * (`tools/memory/`) existed to also qualify its tool names this same way. */
export function unqualifyMcpTool(qualifiedName: string): string {
  const serverName = mcpServerNameOf(qualifiedName);
  if (serverName === null) return qualifiedName;
  return qualifiedName.slice(`mcp__${serverName}__`.length);
}
