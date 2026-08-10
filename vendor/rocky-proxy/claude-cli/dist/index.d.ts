import { AuthController, AuthStatus, LoginOptions, LoginStart, RateLimits, AgentProvider, ProviderCapabilities, SessionOptions, SessionHandlers, AgentSession, PermissionHandler, RockyEvent, SendInput, PermissionMode, ReasoningEffort, McpServerConfig, McpSetServersResult, McpServerStatus, Usage, AccountInfo, ModelDescriptor, TransportError } from '@rocky-proxy/core';
export { resolveClaudeConfigDir, withClaudeProfile } from '@rocky-proxy/core';

/**
 * Drives Claude Code's own authentication via the local `claude` CLI — the same
 * binary this package runs sessions on.
 *
 * - **API key** — the guaranteed path; injected into spawned sessions.
 * - **Subscription** — `claude auth login` opens the system browser and completes
 *   via a localhost callback (no relayable code). We launch it and detect
 *   completion by polling `claude auth status --json`.
 *
 * Unlike the SDK adapter, this exposes Claude's subscription **rate-limit
 * windows** (5-hour / weekly) via the control protocol's `get_usage` request —
 * see {@link rateLimits}.
 */
declare class ClaudeCliAuthController implements AuthController {
    private apiKey;
    private loginProc;
    /** The key to inject into spawned sessions, if the user supplied one. */
    getApiKey(): string | undefined;
    status(): Promise<AuthStatus>;
    startLogin(options?: LoginOptions): Promise<LoginStart>;
    awaitLogin(_loginId?: string, signal?: AbortSignal): Promise<AuthStatus>;
    cancelLogin(_loginId?: string): Promise<void>;
    setApiKey(key: string): Promise<AuthStatus>;
    rateLimits(): Promise<RateLimits | undefined>;
    logout(): Promise<void>;
}

/**
 * The Claude Code provider that drives the local `claude` binary directly
 * (stream-json + control protocol, no Agent SDK). Registered with the facade as
 * `'claude-cli'`, alongside the SDK-backed `'claude'` provider.
 */
declare class ClaudeCliProvider implements AgentProvider {
    readonly id = "claude-cli";
    readonly auth: ClaudeCliAuthController;
    capabilities(): ProviderCapabilities;
    isAvailable(): Promise<boolean>;
    createSession(options: SessionOptions, handlers?: SessionHandlers): Promise<AgentSession>;
}

/**
 * A live Claude Code session backed by the local `claude` binary in headless
 * stream-json mode — no Agent SDK. Turns are written to the CLI's stdin;
 * permissions, interrupt, and model/mode switching ride the control protocol.
 */
declare class ClaudeCliSession implements AgentSession {
    readonly provider = "claude-cli";
    private sessionId;
    private latestUsage;
    private latestAccount;
    /** Models reported by the CLI's `initialize` handshake; empty if unsupported. */
    private supportedModelsList;
    private readonly output;
    /** Stateful per-session decoder: correlates streamed tool-input chunks to ids. */
    private readonly decoder;
    private readonly transport;
    private readonly ready;
    private outputClosed;
    constructor(options: SessionOptions, handler?: PermissionHandler);
    get id(): string | undefined;
    get events(): AsyncIterable<RockyEvent>;
    /**
     * Enable the control protocol before the first turn (matches the SDK's
     * handshake). Best-effort: a stream-json CLI without `initialize` support
     * still works, so we don't fail the session if it errors.
     */
    private initialize;
    private onStream;
    private onClose;
    send(input: SendInput): void;
    steer(input: SendInput): Promise<void>;
    interrupt(): Promise<void>;
    setModel(model?: string): Promise<void>;
    setPermissionMode(mode: PermissionMode): Promise<void>;
    setEffort(_effort?: ReasoningEffort): Promise<void>;
    setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
    mcpStatus(): Promise<McpServerStatus[]>;
    usage(): Promise<Usage | undefined>;
    account(): Promise<AccountInfo | undefined>;
    listModels(): Promise<ModelDescriptor[]>;
    close(): Promise<void>;
}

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
interface ContentBlock {
    type: string;
    [key: string]: unknown;
}
interface RawUsage {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
}
/** `system` messages carry session lifecycle + metadata, keyed by `subtype`. */
interface SystemInitMessage {
    type: 'system';
    subtype: 'init';
    session_id: string;
    model?: string;
    cwd?: string;
    tools?: string[];
    slash_commands?: string[];
    agents?: string[];
    skills?: string[];
    mcp_servers?: {
        name: string;
        status: string;
    }[];
    apiKeySource?: string;
}
interface SystemOtherMessage {
    type: 'system';
    subtype: string;
    session_id?: string;
    compact_metadata?: {
        trigger?: string;
    };
    commands?: (string | {
        name?: string;
    })[];
    task_id?: string;
    summary?: string;
    [key: string]: unknown;
}
interface AssistantMessage {
    type: 'assistant';
    message: {
        content?: unknown;
        usage?: RawUsage;
        model?: string;
    };
    parent_tool_use_id?: string | null;
}
interface UserStreamMessage {
    type: 'user';
    message: {
        content?: unknown;
    };
    parent_tool_use_id?: string | null;
}
interface ResultMessage {
    type: 'result';
    subtype: string;
    result?: string;
    usage?: RawUsage;
    total_cost_usd?: number;
    duration_ms?: number;
    num_turns?: number;
    is_error: boolean;
}
interface StreamEventMessage {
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
        content_block?: {
            type?: string;
            id?: string;
            name?: string;
            input?: unknown;
        };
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
type StreamMessage = SystemInitMessage | SystemOtherMessage | AssistantMessage | UserStreamMessage | ResultMessage | StreamEventMessage;
/** A control request the CLI sends to us (we must answer with a response). */
interface InboundControlRequest {
    type: 'control_request';
    request_id: string;
    request: CanUseToolRequest | {
        subtype: string;
        [key: string]: unknown;
    };
}
/** The CLI asking permission for a tool call (`--permission-prompt-tool stdio`). */
interface CanUseToolRequest {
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
interface PermissionRuleSuggestionWire {
    toolName?: string;
    ruleContent?: string;
    behavior?: 'allow' | 'deny' | 'ask';
    [key: string]: unknown;
}
/** The CLI's reply to a control request we sent. */
interface InboundControlResponse {
    type: 'control_response';
    response: {
        subtype: 'success';
        request_id: string;
        response?: unknown;
    } | {
        subtype: 'error';
        request_id: string;
        error?: string;
    };
}
interface ControlCancelRequest {
    type: 'control_cancel_request';
    request_id: string;
}
/** Anything read off stdout that we recognize structurally. */
type IncomingMessage = StreamMessage | InboundControlRequest | InboundControlResponse | ControlCancelRequest | {
    type: 'keep_alive';
} | {
    type: 'transcript_mirror';
    [key: string]: unknown;
};
/** A user turn written to the CLI's stdin. */
interface OutboundUserMessage {
    type: 'user';
    message: {
        role: 'user';
        content: string;
    };
    parent_tool_use_id: null;
    session_id?: string;
}
/** A control request we send to the CLI (initialize / interrupt / set_*). */
interface OutboundControlRequest {
    type: 'control_request';
    request_id: string;
    request: {
        subtype: string;
        [key: string]: unknown;
    };
}
/** Our reply to the CLI's control request (e.g. a permission decision). */
type OutboundControlResponse = {
    type: 'control_response';
    response: {
        subtype: 'success';
        request_id: string;
        response: unknown;
    } | {
        subtype: 'error';
        request_id: string;
        error: string;
    };
};

/** Handles a conversation (non-control) message. */
type StreamHandler = (message: StreamMessage) => void;
/** Answers a permission control request from the CLI; the resolved value is the
 *  `can_use_tool` result payload sent back verbatim. */
type CanUseToolHandler = (request: CanUseToolRequest, signal: AbortSignal) => Promise<unknown>;
/**
 * Drives the local `claude` binary in headless stream-json mode over stdio.
 *
 * One long-lived process per session. The same newline-delimited JSON pipe
 * carries two interleaved channels:
 * - conversation messages → {@link StreamHandler}
 * - the control protocol: requests we send (`request`, awaiting a response),
 *   and `can_use_tool` requests the CLI sends us (answered via
 *   {@link CanUseToolHandler}, with `control_cancel_request` aborting them).
 *
 * This is exactly what the Agent SDK does internally; we speak it directly so
 * the package has no SDK dependency and reaches every CLI flag.
 */
declare class ClaudeCliTransport {
    private readonly proc;
    private readonly rl;
    private readonly pending;
    private readonly inflightInbound;
    private stderr;
    private closed;
    private idCounter;
    private streamHandler;
    private closeHandler;
    private canUseTool;
    constructor(args: string[], options?: {
        command?: string;
        cwd?: string;
        env?: NodeJS.ProcessEnv;
    });
    onStream(handler: StreamHandler): void;
    onCanUseTool(handler: CanUseToolHandler): void;
    /** Invoked once when the CLI process exits unexpectedly. */
    onClose(handler: (error?: TransportError) => void): void;
    /**
     * Queue a user turn on stdin. `content` may be a plain string or a
     * content-block array (e.g. `[{type:'text',text:'…'},{type:'image',…}]`)
     * for adapters that send image attachments. The stream-json wire format
     * accepts the same `MessageParam.content` union as the Agent SDK.
     */
    sendUser(content: string | unknown[], sessionId?: string): void;
    /** Send a control request and await the CLI's success response. */
    control<T = unknown>(subtype: string, extra?: Record<string, unknown>): Promise<T>;
    close(): void;
    private write;
    private onLine;
    private dispatch;
    private handleInboundControl;
    private onExit;
    private failAll;
}

/**
 * Normalize one raw CLI stream-json message into zero or more {@link RockyEvent}s.
 *
 * Identical mapping to the SDK-backed adapter — the CLI emits the same message
 * shapes the SDK passes through. Text/thinking come from `stream_event` deltas
 * (we pass `--include-partial-messages`), so the assembled `assistant` message
 * contributes only `tool_call`s, avoiding duplicate text. Unmapped messages
 * become a `raw` event so consumers can still reach the native payload 1:1.
 */
declare function normalizeClaudeMessage(message: StreamMessage): RockyEvent[];
/**
 * Stateful stream decoder for the live session.
 *
 * `normalizeClaudeMessage` is pure and stateless — correct for text/thinking
 * deltas, which are self-contained. But a tool call's input streams as
 * `input_json_delta` chunks that carry ONLY a block index, not the tool id. To
 * emit {@link ToolInputDeltaEvent}s tagged with the right id we must remember the
 * id announced by the preceding `content_block_start`. Anthropic streams content
 * blocks sequentially (one open at a time), so a single "current block" pointer
 * is sufficient and simplest.
 *
 * One decoder instance per {@link ClaudeCliSession}. Every non-`stream_event`
 * message delegates to the pure {@link normalizeClaudeMessage} unchanged — the
 * assembled `assistant` message still emits the authoritative complete
 * `tool_call`. These streamed events are best-effort live preview only.
 */
declare class ClaudeStreamDecoder {
    /** The tool_use block currently streaming its input, or null. */
    private current;
    normalize(message: StreamMessage): RockyEvent[];
    private decodeStreamEvent;
}

/**
 * Build the transport's `can_use_tool` handler from a provider-agnostic
 * {@link PermissionHandler}.
 *
 * The resolved object is sent back over the control channel verbatim. The CLI
 * requires `updatedInput` on an allow decision — we echo the original input when
 * the handler didn't rewrite it. `toolUseID` is echoed back to correlate. For an
 * "always allow" decision we return the CLI's own `permission_suggestions` as
 * `updatedPermissions`, which is how a durable allow rule is persisted.
 */
declare function buildCanUseTool(handler: PermissionHandler): CanUseToolHandler;

/**
 * Build the `claude` argv for a session from provider-agnostic options.
 *
 * Unlike the SDK adapter, this drives the binary directly — so every CLI flag
 * is reachable. We always enable the stream-json + control-protocol mode, then
 * append the configured knobs. `cwd`/`env` are applied at spawn, not as flags.
 */
declare function buildClaudeArgs(opts: SessionOptions): string[];

/** One window in the CLI's `get_usage` control response. */
interface UsageWindow {
    utilization: number;
    resets_at: string | null;
}
/**
 * Response shape of the `get_usage` control request.
 *
 * This is the same data the interactive `/usage` screen shows — the
 * subscription's rolling windows. The Agent SDK can request it too, but none of
 * the surveyed CLI wrappers surface it. Verified against `claude` 2.1.x.
 */
interface GetUsageResponse {
    subscription_type?: string;
    rate_limits_available?: boolean;
    rate_limits?: {
        five_hour?: UsageWindow | null;
        seven_day?: UsageWindow | null;
        seven_day_opus?: UsageWindow | null;
        seven_day_sonnet?: UsageWindow | null;
        [key: string]: UsageWindow | null | undefined;
    };
}
/**
 * Map the CLI `get_usage` response into the unified {@link RateLimits} shape.
 *
 * `five_hour` → primary, `seven_day` → secondary, matching how Codex's windows
 * are mapped so the same UI meters render for both providers. Returns
 * `undefined` when the account exposes no subscription windows (e.g. API-key
 * billing, where `rate_limits_available` is false).
 */
declare function mapClaudeUsage(resp: GetUsageResponse | undefined): RateLimits | undefined;
/**
 * Read the current subscription rate-limit windows by driving a short-lived
 * `claude` process: spawn → `initialize` → `get_usage` → close. Non-interactive
 * (no turn is sent). Returns `undefined` on any failure or when no windows are
 * exposed, so the UI degrades gracefully.
 */
declare function readRateLimits(env?: NodeJS.ProcessEnv): Promise<RateLimits | undefined>;

export { type AssistantMessage, type CanUseToolRequest, ClaudeCliAuthController, ClaudeCliProvider, ClaudeCliSession, ClaudeCliTransport, ClaudeStreamDecoder, type ContentBlock, type ControlCancelRequest, type GetUsageResponse, type InboundControlRequest, type InboundControlResponse, type IncomingMessage, type OutboundControlRequest, type OutboundControlResponse, type OutboundUserMessage, type PermissionRuleSuggestionWire, type RawUsage, type ResultMessage, type StreamEventMessage, type StreamMessage, type SystemInitMessage, type SystemOtherMessage, type UserStreamMessage, buildCanUseTool, buildClaudeArgs, mapClaudeUsage, normalizeClaudeMessage, readRateLimits };
