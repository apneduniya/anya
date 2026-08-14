/**
 * ADR 0011 §3: the resolved `CapabilityKey` set becomes a session's tool
 * surface, in three independent layers — this module is layers 1 and 2.
 * Layer 3 (`PermissionHandler`, the confirmation gate) is `permissions.ts`.
 *
 * Pure given its inputs — no DB, no I/O — so it's tested directly rather
 * than only indirectly through a full session construction.
 */
import type { McpServerConfig } from "@rocky-proxy/sdk";
import {
  ARCHIVE_MCP_SERVER_NAME,
  ARCHIVE_TOOL_NAMES,
} from "../tools/archive/server.js";
import {
  MEMORY_MCP_SERVER_NAME,
  MEMORY_TOOL_NAMES,
} from "../tools/memory/server.js";
import {
  ROLES_MCP_SERVER_NAME,
  ROLES_TOOL_NAMES,
} from "../tools/roles/server.js";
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
import {
  WORKSPACE_MCP_SERVER_NAME,
  WORKSPACE_TOOL_NAMES,
} from "../tools/workspace/server.js";
import {
  BROWSER_MCP_SERVER_NAME,
  BROWSER_TOOL_NAMES,
} from "../tools/browser/server.js";
import {
  connectionIdFromServerName,
  externalUserIdFor,
  pipedreamServerName,
  PIPEDREAM_SERVER_PREFIX,
} from "../tools/pipedream/index.js";
import type { ConnectionScopeRow } from "../tools/pipedream/scope.js";
import {
  isShareableConnectionScope,
  resolveConnectionScope,
} from "../tools/pipedream/scope.js";
import {
  classifyPipedreamTool,
  type PipedreamToolAnnotations,
} from "../tools/pipedream/tool-classification.js";
import type { Asker, TurnScope } from "../scope/types.js";
import { visibleTo } from "../scope/visible.js";

/** The MCP servers this codebase can construct a session with whose *name* is
 * known at compile time — Pipedream servers are runtime data (one per
 * connection) and are recognised by {@link PIPEDREAM_SERVER_PREFIX} instead,
 * never added to this list. */
const KNOWN_MCP_SERVER_NAMES = [
  MEMORY_MCP_SERVER_NAME,
  ARCHIVE_MCP_SERVER_NAME,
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
 */
export const DENIED_BUILTIN_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "AskUserQuestion",
] as const;

export interface SessionToolConfig {
  readonly mcpServers: Record<string, McpServerConfig>;
  /**
   * Every tool this session may use *at all* — reads and writes both. This is
   * ADR 0011 §3 layer 2, and it is what `permissions.ts` re-checks: a tool
   * absent from here is denied outright, never merely questioned.
   */
  readonly permittedTools: readonly string[];
  /**
   * The subset handed to the SDK as its own `allowedTools`: **read-classified
   * tools only**.
   *
   * The split is not a refinement, it fixes a hole. `--allowedTools` means
   * *pre-approved* to the Claude CLI, so a tool listed there never produces a
   * `can_use_tool` control request (`vendor/rocky-proxy/claude-cli/src/
   * options.ts:50` builds the flag; `transport.ts:189` is where the handler
   * would otherwise be invoked). Layer 2 therefore does not compose with layer
   * 3 — it *suppresses* it. Every write tool listed in `allowedTools` ran with
   * no confirmation at all.
   *
   * Caught by walking a real share through `pnpm mock:whatsapp`: the grant row
   * landed in `scope_grants` while `pending_confirmations` stayed empty. No test
   * could have found it — `permissions.live.test.ts` calls the handler directly,
   * so it proves the handler's logic and says nothing about whether the handler
   * is ever *reached*.
   *
   * So writes are deliberately left out of the SDK's list. With
   * `permissionMode: "default"` an unlisted tool is neither pre-approved nor
   * blocked: the CLI asks, `onPermission` answers, and the gate runs.
   */
  readonly preApprovedTools: readonly string[];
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

/** One connection's data, already loaded from the database by the caller
 * (`turn.ts`, alongside `groupJids`/`roleTierIds` — the same fresh-per-turn
 * reasoning applies: a revoked connection or a widened scope must take effect
 * on the very next message). Kept as plain data so
 * {@link resolvePipedreamSessionTools} stays pure and unit-testable without a
 * database, matching this module's own header note. */
export interface PipedreamConnectionData {
  readonly connectionId: string;
  readonly appSlug: string;
  readonly connectorJid: Asker["jid"];
  readonly scopes: readonly ConnectionScopeRow[];
  readonly tools: readonly {
    readonly toolName: string;
    readonly annotations: PipedreamToolAnnotations | null;
  }[];
}

/**
 * Layer 1 (server omission) + layer 2 (`permittedTools`/`preApprovedTools`
 * restriction), generalised from one hardcoded vendor (Notion) to however
 * many Pipedream connections this organization currently has active.
 *
 * One server is mounted **per connection**, not per app — a member's personal
 * Gmail and the chapter's shared Gmail are two distinct connections of the
 * same `appSlug` and must never collapse into one server name, or whichever
 * connection happened to load last would silently win (plan 0003 §5, edge
 * case 9). Each tool within each connection is independently checked against
 * that connection's own resolved scope for this asker and this room — a
 * connection with zero visible tools is omitted entirely (layer 1), exactly
 * like the Notion server used to be omitted when no capability covered it.
 *
 * `buildServerConfig` is a callback rather than this function importing
 * `tools/pipedream/index.ts`'s config builder directly, so the actual
 * Pipedream client config, minted access token, and `NODE_ENV` resolution —
 * all of them async or environment-reading concerns — stay in `turn.ts`
 * alongside the rest of this turn's setup, and this function stays a pure
 * function of its inputs, testable with a fake builder.
 */
export function resolvePipedreamSessionTools(
  connections: readonly PipedreamConnectionData[],
  asker: Asker,
  turn: TurnScope,
  buildServerConfig: (target: {
    readonly appSlug: string;
    readonly externalUserId: string;
  }) => McpServerConfig,
): SessionToolConfig {
  const mcpServers: Record<string, McpServerConfig> = {};
  const permittedTools: string[] = [];
  const preApprovedTools: string[] = [];

  for (const connection of connections) {
    const serverName = pipedreamServerName(connection.connectionId);
    let visibleCount = 0;

    for (const tool of connection.tools) {
      const classification = classifyPipedreamTool(
        connection.appSlug,
        tool.toolName,
        tool.annotations,
      );
      const resolvedScope = resolveConnectionScope(
        connection.scopes,
        tool.toolName,
        classification,
        connection.connectorJid,
      );
      // Defence in depth: scope-setting is meant to refuse `internal`
      // already (`tools/pipedream/scope.ts`'s `isShareableConnectionScope`),
      // but re-checking here costs nothing and means a bug in that refusal
      // cannot turn into a mounted tool.
      if (!isShareableConnectionScope(resolvedScope)) continue;
      if (!visibleTo(asker, turn, resolvedScope)) continue;

      const qualified = qualifyMcpTool(serverName, tool.toolName);
      permittedTools.push(qualified);
      if (classification === "read") preApprovedTools.push(qualified);
      visibleCount += 1;
    }

    if (visibleCount === 0) continue;
    mcpServers[serverName] = buildServerConfig({
      appSlug: connection.appSlug,
      externalUserId: externalUserIdFor(connection.connectionId),
    });
  }

  return { mcpServers, permittedTools, preApprovedTools };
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
