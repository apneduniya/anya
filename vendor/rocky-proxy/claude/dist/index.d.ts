import { AuthController, AuthStatus, LoginOptions, LoginStart, RateLimits, AgentProvider, ProviderCapabilities, SessionOptions, SessionHandlers, AgentSession, PermissionHandler, RockyEvent, SendInput, PermissionMode, ReasoningEffort, McpServerConfig, McpSetServersResult, McpServerStatus, Usage, AccountInfo, ModelDescriptor } from '@rocky-proxy/core';
import { SDKMessage, CanUseTool, Options } from '@anthropic-ai/claude-agent-sdk';

/**
 * Drives Claude Code's own authentication on the local machine.
 *
 * Two routes, matching what the Claude CLI actually supports:
 * - **API key** — the guaranteed path; injected into spawned sessions.
 * - **Subscription** — `claude auth login` opens the system browser and completes
 *   via a localhost callback (it does not emit a code to relay). rocky-proxy
 *   launches it and detects completion by polling `claude auth status --json`.
 *
 * Status is read from `claude auth status --json` (structured: account email,
 * org, plan). Claude's CLI does not expose rate-limit windows, so
 * {@link rateLimits} returns `undefined`.
 */
declare class ClaudeAuthController implements AuthController {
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

/** The Claude Code provider. Registered with the SDK facade as `'claude'`. */
declare class ClaudeProvider implements AgentProvider {
    readonly id = "claude";
    readonly auth: ClaudeAuthController;
    capabilities(): ProviderCapabilities;
    isAvailable(): Promise<boolean>;
    createSession(options: SessionOptions, handlers?: SessionHandlers): Promise<AgentSession>;
}

/** A live Claude Code session backed by the Agent SDK in streaming-input mode. */
declare class ClaudeSession implements AgentSession {
    readonly provider = "claude";
    private sessionId;
    private latestUsage;
    private readonly input;
    private readonly output;
    private readonly abort;
    private readonly query;
    private readonly pumpDone;
    constructor(options: SessionOptions, handler?: PermissionHandler);
    get id(): string | undefined;
    get events(): AsyncIterable<RockyEvent>;
    private inputIterable;
    private pump;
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
 * Normalize one Claude Agent SDK message into zero or more {@link RockyEvent}s.
 *
 * Text/thinking are emitted from `stream_event` deltas (we force
 * `includePartialMessages`), so the assembled `assistant` message contributes
 * only `tool_call`s — avoiding duplicate text. Anything we do not map becomes a
 * `raw` event so consumers can still reach the native payload 1:1.
 */
declare function normalizeClaudeMessage(message: SDKMessage): RockyEvent[];

/**
 * Build a Claude `canUseTool` callback that delegates every approval to a
 * provider-agnostic {@link PermissionHandler}.
 *
 * For an "always allow" decision we echo back the SDK's own `suggestions` as
 * `updatedPermissions`, which is how the SDK persists a durable allow rule.
 */
declare function buildCanUseTool(handler: PermissionHandler): CanUseTool;

/**
 * Map provider-agnostic {@link SessionOptions} onto Claude Agent SDK `Options`.
 *
 * The dynamic pieces (`prompt`, `canUseTool`, `abortController`) are attached by
 * the session, not here. `includePartialMessages` is forced on so we receive
 * token-level deltas. `providerOptions` is spread last as an escape hatch.
 */
declare function mapClaudeOptions(opts: SessionOptions): Options;

export { ClaudeAuthController, ClaudeProvider, ClaudeSession, buildCanUseTool, mapClaudeOptions, normalizeClaudeMessage };
