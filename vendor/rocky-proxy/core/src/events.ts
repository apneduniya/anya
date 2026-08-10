import type { ContextWindow } from './context.js';
import type { AccountInfo, McpServerStatus, Usage } from './usage.js';

/**
 * The unified, provider-agnostic event stream.
 *
 * Both the Claude Agent SDK message union and the Codex app-server
 * notifications are normalized into this single discriminated union, so a
 * consumer (the web UI, the live harness) handles one shape regardless of
 * backend. Permission requests are NOT in this union — they are a
 * request/response concern handled by the {@link PermissionHandler}.
 */
export type RockyEvent =
  | SessionInitEvent
  | TextDeltaEvent
  | ThinkingDeltaEvent
  | ToolCallStartEvent
  | ToolInputDeltaEvent
  | ToolCallEvent
  | ToolOutputDeltaEvent
  | ToolResultEvent
  | PlanEvent
  | TodoEvent
  | UsageEvent
  | ContextWindowEvent
  | SubagentEvent
  | CommandsChangedEvent
  | CompactBoundaryEvent
  | McpStatusEvent
  | TurnDiffEvent
  | WarningEvent
  | ResultEvent
  | ErrorEvent
  | RawEvent;

/** Emitted once when the backend session is ready. */
export interface SessionInitEvent {
  type: 'session_init';
  sessionId: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  slashCommands?: string[];
  agents?: string[];
  skills?: string[];
  mcpServers?: McpServerStatus[];
  account?: AccountInfo;
}

/** Incremental assistant output text. */
export interface TextDeltaEvent {
  type: 'text_delta';
  text: string;
}

/** Incremental reasoning/thinking text. */
export interface ThinkingDeltaEvent {
  type: 'thinking_delta';
  text: string;
}

/**
 * A tool call has *started* streaming its input, before the arguments are fully
 * assembled. Carries the id + name so a consumer can create a provisional tool
 * row (and route to an artifact) the moment writing begins.
 *
 * EPHEMERAL: emitted live only — never persisted, never in the replay buffer.
 * The authoritative {@link ToolCallEvent} (with fully-parsed `input`) always
 * follows once the block completes, so reload/replay is unaffected. See
 * {@link isTransientRockyEvent}.
 */
export interface ToolCallStartEvent {
  type: 'tool_call_start';
  /** Stable id, shared with the eventual {@link ToolCallEvent} and its result. */
  id: string;
  name: string;
  /** Set when this call happens inside a subagent. */
  parentToolUseId?: string;
}

/**
 * An incremental chunk of a tool call's input, as the model writes it. `delta`
 * is a fragment of the raw argument JSON (Anthropic `input_json_delta`), to be
 * concatenated in order; it is NOT valid JSON on its own.
 *
 * EPHEMERAL: live only, like {@link ToolCallStartEvent}.
 */
export interface ToolInputDeltaEvent {
  type: 'tool_input_delta';
  /** Matches the {@link ToolCallStartEvent}/{@link ToolCallEvent} id. */
  id: string;
  /** A fragment of the raw input JSON (concatenate in arrival order). */
  delta: string;
}

/** The agent invoked a tool. */
export interface ToolCallEvent {
  type: 'tool_call';
  /** Stable id, matched by the corresponding {@link ToolResultEvent}. */
  id: string;
  name: string;
  input: unknown;
  /** Set when this call happens inside a subagent. */
  parentToolUseId?: string;
}

/**
 * An incremental chunk of a running tool's OUTPUT (e.g. live terminal stdout from
 * a Codex command execution), matched to its {@link ToolCallEvent} by id.
 *
 * EPHEMERAL: live only — never persisted, never replayed (see
 * {@link isTransientRockyEvent}). The authoritative {@link ToolResultEvent} with
 * the full aggregated output always follows on completion, so reload is
 * unaffected.
 */
export interface ToolOutputDeltaEvent {
  type: 'tool_output_delta';
  /** Matches the {@link ToolCallEvent}/{@link ToolResultEvent} id. */
  id: string;
  /** A fragment of the tool's output (concatenate in arrival order). */
  delta: string;
}

/** The result of a previously-emitted tool call. */
export interface ToolResultEvent {
  type: 'tool_result';
  id: string;
  output: unknown;
  isError: boolean;
  /**
   * Wall-clock execution time in milliseconds, when the backend reports it.
   * Codex's app-server carries this on command/MCP/dynamic tool items; the
   * Claude CLI does not surface a per-tool duration, so it stays undefined there.
   */
  durationMs?: number;
}

/** A proposed plan (Codex plan / Claude ExitPlanMode). */
export interface PlanEvent {
  type: 'plan';
  entries: PlanEntry[];
}

export interface PlanEntry {
  content: string;
  status?: 'pending' | 'in_progress' | 'completed';
}

/** A task checklist (Claude TodoWrite / Codex plan updates). */
export interface TodoEvent {
  type: 'todo';
  items: PlanEntry[];
  /**
   * The turn this checklist belongs to (Codex `turnId`). Lets the store keep ONE
   * live todo block per turn even when plan updates interleave with tool activity.
   * Omitted by providers that emit todos adjacently (Claude) — the store falls
   * back to positional coalescing then.
   */
  turnId?: string;
}

/** Token/cost usage update. */
export interface UsageEvent {
  type: 'usage';
  usage: Usage;
}

/** Live context-window occupancy update (how full the window is right now). */
export interface ContextWindowEvent {
  type: 'context';
  context: ContextWindow;
}

/** Lifecycle signal for a delegated subagent. */
export interface SubagentEvent {
  type: 'subagent';
  phase: 'started' | 'update' | 'completed';
  agentId: string;
  name?: string;
  detail?: string;
}

/** The set of available slash commands changed. */
export interface CommandsChangedEvent {
  type: 'commands_changed';
  slashCommands: string[];
}

/**
 * MCP server connection statuses changed on the live session — emitted after a
 * {@link AgentSession.setMcpServers} call succeeds, so the UI can update its
 * server list without polling.
 */
export interface McpStatusEvent {
  type: 'mcp_status';
  servers: McpServerStatus[];
}

/** Conversation history was compacted. */
export interface CompactBoundaryEvent {
  type: 'compact_boundary';
  reason?: string;
}

/**
 * The cumulative unified diff for the current turn (all file changes so far).
 * Emitted as the agent edits; the renderer shows one live "changes" view per turn.
 */
export interface TurnDiffEvent {
  type: 'turn_diff';
  /** The aggregated unified diff across the turn's file changes. */
  diff: string;
  /**
   * The turn this cumulative diff belongs to (Codex `turnId`). Lets the store
   * keep ONE live diff block per turn even when `turn/diff/updated` events
   * interleave with tool/text blocks (each diff supersedes the prior).
   */
  turnId?: string;
}

/**
 * A non-blocking warning from the backend, worth showing but not an error and not
 * session-fatal. Kept distinct from {@link ErrorEvent} because consumers suppress
 * non-fatal errors — warnings should render (inline in the transcript), not be
 * dropped or trigger error handling.
 */
export interface WarningEvent {
  type: 'warning';
  message: string;
  /** Source class: guardian policy, API deprecation, config problem, or general. */
  kind: 'guardian' | 'deprecation' | 'config' | 'general';
  code?: string;
}

/** A turn finished. */
export interface ResultEvent {
  type: 'result';
  subtype: 'success' | 'error' | 'interrupted';
  text?: string;
  usage?: Usage;
  durationMs?: number;
  numTurns?: number;
  isError: boolean;
}

/** An error surfaced by the backend. */
export interface ErrorEvent {
  type: 'error';
  message: string;
  code?: string;
  /**
   * Severity of the error:
   * - `true`  — the session is dead; no further turns are possible (stream threw / transport
   *             closed). Consumers should surface it AND disable further input.
   * - omitted — a real error worth notifying the user, but the session may continue.
   * - `false` — a non-fatal warning that should NOT notify (e.g. "image attachments unsupported").
   */
  fatal?: boolean;
  /**
   * The backend is auto-retrying the failed operation (Codex `error.willRetry`).
   * When `true` the error is transient — the turn may still succeed — so consumers
   * should render it softly ("Reconnecting…") or suppress it rather than treat it
   * as terminal or notify. Omitted/`false` means terminal (surface it).
   */
  retryable?: boolean;
}

/**
 * Escape hatch carrying the backend's native, unmapped message verbatim.
 * Lets power users reach 1:1 with the underlying CLI without us modeling
 * every field.
 */
export interface RawEvent {
  type: 'raw';
  provider: string;
  data: unknown;
}

/**
 * Transient (ephemeral) events model live, in-flight UI state — the streaming of
 * a tool call's input before it is complete. They are the single source of truth
 * for "do not persist / do not replay": persisting them would bloat the
 * transcript and, worse, leave a corrupt partial tool call if a turn is
 * interrupted mid-stream. The authoritative {@link ToolCallEvent} always follows,
 * so nothing durable is lost by dropping these.
 */
export function isTransientRockyEvent(event: RockyEvent): boolean {
  return (
    event.type === 'tool_call_start' ||
    event.type === 'tool_input_delta' ||
    event.type === 'tool_output_delta'
  );
}
