/**
 * Wire types for driving the local `claude` binary in headless stream-json mode.
 *
 * These are NOT the Agent SDK's types — they are the raw newline-delimited JSON
 * messages the CLI emits on stdout and accepts on stdin when run with
 * `--output-format stream-json --input-format stream-json`. The SDK is a thin
 * wrapper over this exact protocol; we speak it directly so this package has no
 * SDK dependency. Shapes verified against `@anthropic-ai/claude-agent-sdk`
 * 0.3.177 and `claude` 2.1.x.
 *
 * Two channels share the one stdio pipe:
 * - **stream messages** (`system`/`assistant`/`user`/`result`/`stream_event`) —
 *   the conversation, normalized into {@link RockyEvent} by `normalize.ts`.
 * - **control messages** (`control_request`/`control_response`/…) — a JSON-RPC
 *   -like side channel for permissions, interrupt, set_model, etc.
 */

/** A minimal structural view of an Anthropic content block. */
export interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** `system` messages carry session lifecycle + metadata, keyed by `subtype`. */
export interface SystemInitMessage {
  type: 'system';
  subtype: 'init';
  session_id: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  slash_commands?: string[];
  agents?: string[];
  skills?: string[];
  mcp_servers?: { name: string; status: string }[];
  apiKeySource?: string;
}

export interface SystemOtherMessage {
  type: 'system';
  subtype: string;
  session_id?: string;
  compact_metadata?: { trigger?: string };
  commands?: (string | { name?: string })[];
  task_id?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface AssistantMessage {
  type: 'assistant';
  message: { content?: unknown; usage?: RawUsage; model?: string };
  parent_tool_use_id?: string | null;
}

export interface UserStreamMessage {
  type: 'user';
  message: { content?: unknown };
  parent_tool_use_id?: string | null;
}

export interface ResultMessage {
  type: 'result';
  subtype: string;
  result?: string;
  usage?: RawUsage;
  total_cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
  is_error: boolean;
}

export interface StreamEventMessage {
  type: 'stream_event';
  /**
   * Set on subagent tool calls (the block belongs to a delegated agent), null or
   * absent for the main agent. Lives at the message top level, NOT inside `event`.
   */
  parent_tool_use_id?: string | null;
  event: {
    type?: string;
    /**
     * Position of the content block within the assistant message. Correlates a
     * `content_block_start` with its following `content_block_delta`s and the
     * `content_block_stop`. Blocks stream sequentially (one open at a time).
     */
    index?: number;
    /**
     * Present on `content_block_start`. For a tool call, `type` is `'tool_use'`
     * and `id`/`name` identify it (verified against `claude` 2.1.x: shape is the
     * Anthropic API's `content_block`, snake_case, NOT the SDK's `toolUse`).
     */
    content_block?: { type?: string; id?: string; name?: string; input?: unknown };
    /**
     * Present on `content_block_delta`. `partial_json` carries a fragment of a
     * tool's input JSON (`input_json_delta`); `signature` is a thinking
     * signature we ignore.
     */
    delta?: {
      type?: string;
      text?: string;
      thinking?: string;
      partial_json?: string;
      signature?: string;
    };
  };
}

/** Any conversation (non-control) message read from the CLI's stdout. */
export type StreamMessage =
  | SystemInitMessage
  | SystemOtherMessage
  | AssistantMessage
  | UserStreamMessage
  | ResultMessage
  | StreamEventMessage;

// ---------------------------------------------------------------------------
// Control channel
// ---------------------------------------------------------------------------

/** A control request the CLI sends to us (we must answer with a response). */
export interface InboundControlRequest {
  type: 'control_request';
  request_id: string;
  request: CanUseToolRequest | { subtype: string; [key: string]: unknown };
}

/** The CLI asking permission for a tool call (`--permission-prompt-tool stdio`). */
export interface CanUseToolRequest {
  subtype: 'can_use_tool';
  tool_name: string;
  input: Record<string, unknown>;
  tool_use_id?: string;
  agent_id?: string;
  title?: string;
  display_name?: string;
  description?: string;
  permission_suggestions?: PermissionRuleSuggestionWire[];
  blocked_path?: string;
  decision_reason?: unknown;
}

export interface PermissionRuleSuggestionWire {
  toolName?: string;
  ruleContent?: string;
  behavior?: 'allow' | 'deny' | 'ask';
  [key: string]: unknown;
}

/** The CLI's reply to a control request we sent. */
export interface InboundControlResponse {
  type: 'control_response';
  response:
    | { subtype: 'success'; request_id: string; response?: unknown }
    | { subtype: 'error'; request_id: string; error?: string };
}

export interface ControlCancelRequest {
  type: 'control_cancel_request';
  request_id: string;
}

/** Anything read off stdout that we recognize structurally. */
export type IncomingMessage =
  | StreamMessage
  | InboundControlRequest
  | InboundControlResponse
  | ControlCancelRequest
  | { type: 'keep_alive' }
  | { type: 'transcript_mirror'; [key: string]: unknown };

/** A user turn written to the CLI's stdin. */
export interface OutboundUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id?: string;
}

/** A control request we send to the CLI (initialize / interrupt / set_*). */
export interface OutboundControlRequest {
  type: 'control_request';
  request_id: string;
  request: { subtype: string; [key: string]: unknown };
}

/** Our reply to the CLI's control request (e.g. a permission decision). */
export type OutboundControlResponse = {
  type: 'control_response';
  response:
    | { subtype: 'success'; request_id: string; response: unknown }
    | { subtype: 'error'; request_id: string; error: string };
};
