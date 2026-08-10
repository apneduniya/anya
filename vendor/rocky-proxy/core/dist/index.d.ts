/**
 * Provider-agnostic configuration for creating a session.
 *
 * Each adapter maps the subset it supports onto its backend (Claude Agent SDK
 * options / Codex app-server params). Anything a backend does not understand is
 * ignored; use {@link SessionOptions.providerOptions} for backend-specific knobs.
 */
interface SessionOptions {
    /** Working directory the agent operates in. Defaults to the current process cwd. */
    cwd?: string;
    /** Model id to use (provider-specific, e.g. a Claude or Codex model name). */
    model?: string;
    /** How tool permissions are gated for the session. */
    permissionMode?: PermissionMode;
    /** Tools to pre-approve without prompting (provider tool names / patterns). */
    allowedTools?: string[];
    /** Tools to always block. */
    disallowedTools?: string[];
    /** MCP servers to make available to the agent, keyed by server name. */
    mcpServers?: Record<string, McpServerConfig>;
    /** Skills to enable, or `'all'` to enable every discovered skill. */
    skills?: string[] | 'all';
    /** Named subagents the main agent may delegate to. */
    agents?: Record<string, AgentDefinition>;
    /** Custom system prompt, or an instruction appended to the default one. */
    systemPrompt?: string | {
        append: string;
    };
    /** Resume an existing session by its id (provider session/thread id). */
    resume?: string;
    /** When resuming, fork into a new session instead of continuing in place. */
    forkSession?: boolean;
    /**
     * Start this session as a NATIVE FORK of an existing thread: fork the given
     * (persisted) thread id, then resume the fork, so the new session carries the
     * source thread's real backend history. One-time, at session start; takes
     * precedence over {@link resume}. Only meaningful for providers with
     * `capabilities().nativeFork` (Codex `thread/fork`); other providers ignore it
     * and the caller falls back to a text-seeded transcript-clone fork.
     */
    forkFrom?: string;
    /** Reasoning effort for models that support it. */
    effort?: ReasoningEffort;
    /** Extra environment variables for the spawned backend process. */
    env?: Record<string, string>;
    /** Escape hatch: options passed straight through to the underlying backend. */
    providerOptions?: Record<string, unknown>;
}
/**
 * Permission gating mode. Mirrors Claude Code's modes; Codex maps these onto its
 * collaboration mode + approval policy.
 */
type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions';
type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';
interface McpServerConfig {
    /** Transport. Defaults to `'stdio'` when a `command` is given, else `'http'`. */
    type?: 'stdio' | 'sse' | 'http';
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
}
interface AgentDefinition {
    description: string;
    prompt: string;
    tools?: string[];
    model?: string;
}

/**
 * A provider-agnostic description of one selectable model, normalized from each
 * backend's native listing (Codex `model/list`, the Claude Agent SDK's
 * `supportedModels()`, the Claude CLI `initialize` handshake, …).
 *
 * This is the "evergreen" alternative to a hardcoded model catalog: the ids and
 * descriptions come from the live backend, so they never drift out of date.
 */
interface ModelDescriptor {
    /** The id to pass back as {@link SessionOptions.model}. */
    id: string;
    /** Human-readable name for the picker. */
    displayName: string;
    /** Short capability blurb, when the backend provides one. */
    description?: string;
    /** Reasoning-effort levels this model accepts (Codex). Empty/undefined ⇒ none. */
    reasoningEfforts?: ReasoningEffort[];
    /** The effort the backend would default to (Codex). */
    defaultReasoningEffort?: ReasoningEffort;
    /** Whether the model honours an effort setting at all (Claude). */
    supportsEffort?: boolean;
    /** True for the backend's own default pick — used to seed the initial selection. */
    isDefault?: boolean;
}

/**
 * Rich message input primitives for {@link AgentSession.send} / {@link AgentSession.steer}.
 *
 * A plain `string` is always accepted as shorthand for `{ text }` with no attachments.
 * Pass a {@link MessageInput} when attaching images or file references.
 */
/**
 * An inline image attachment. The image is base64-encoded and sent directly in
 * the message — no server-side storage. Supported MIME types match what
 * Claude's API accepts; backends that don't support images receive the text
 * content only and emit a non-fatal error.
 */
interface ImageAttachment {
    kind: 'image';
    /** Raw base64-encoded image bytes (no `data:…;base64,` URI prefix). */
    data: string;
    /** MIME type of the image. */
    mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    /** Original filename, used for UI display only. */
    name?: string;
}
/**
 * A file reference inserted via an `@`-mention in the composer. The path is
 * relative to the session cwd. It is kept as a distinct type for provider- or
 * feature-specific handling; note that on its own it carries no content, so an
 * adapter that receives one and does nothing with it delivers nothing to the
 * model. Uploaded documents use {@link DocumentAttachment} (which carries the
 * already-extracted content) rather than this bare reference.
 */
interface FileReference {
    kind: 'file';
    /** Path relative to the session cwd, as resolved by `@`-autocomplete. */
    path: string;
}
/**
 * An uploaded document whose content has ALREADY been extracted in the desktop
 * app (main process). The proxy performs no parsing — it only maps the carried
 * content onto each provider's content-block shape. Delivering content inline
 * this way needs no agent tool call, so it reaches the model regardless of the
 * session's permission mode.
 *
 * Exactly one of `text` / `base64` is the payload:
 * - `text`  — extracted text/markdown (spreadsheets, docx, pptx) or raw source
 *   (text-native/code files, incl. html). The default path for every provider.
 * - `base64` + `mediaType` — raw bytes for a provider's native document block
 *   (currently PDF on Claude). Backends without native document support fall
 *   back to `text`.
 */
interface DocumentAttachment {
    kind: 'document';
    /** Original filename — used to label the content for the model and in the UI. */
    name: string;
    /** Extracted text / raw source. Present for all providers except the native-block path. */
    text?: string;
    /** Raw base64 bytes (no `data:` prefix) for a native document block, e.g. a PDF. */
    base64?: string;
    /** MIME type accompanying `base64`, e.g. `application/pdf`. */
    mediaType?: string;
    /** True when `text` was capped; the full file is staged at {@link stagedPath}. */
    truncated?: boolean;
    /** In-workspace path of the full file (backstop the agent can read on request). */
    stagedPath?: string;
}
/** An attachment carried alongside a message turn. */
type Attachment = ImageAttachment | FileReference | DocumentAttachment;
/**
 * A resolved skill reference: the display name and the on-disk path to its
 * `SKILL.md`. Carried on {@link MessageInput.skills} so a backend that supports
 * native skill invocation (Codex `skill` UserInput) can load it directly. Other
 * providers ignore this field and receive skills as injected text instead.
 */
interface SkillReference {
    name: string;
    path: string;
}
/**
 * A rich user turn — text plus optional inline attachments.
 *
 * Adapters that cannot honour a particular attachment type (e.g. Codex with
 * images) emit a non-fatal `error` event and continue with the text content.
 */
interface MessageInput {
    text: string;
    /**
     * Inline images and file references to include in this turn.
     * Order is preserved when building the provider's content block array.
     */
    attachments?: Attachment[];
    /**
     * Resolved skills to deliver as NATIVE skill items (Codex). Populated only for
     * providers that support native skills; other providers leave this unset and
     * receive skills as injected `<skill>` text. See {@link SkillReference}.
     */
    skills?: SkillReference[];
}
/**
 * Accepted by {@link AgentSession.send} and {@link AgentSession.steer}.
 * A bare string is equivalent to `{ text: string, attachments: [] }`.
 */
type SendInput = string | MessageInput;
/** Normalize any {@link SendInput} to a {@link MessageInput}. */
declare function toMessageInput(input: SendInput): MessageInput;
/**
 * Render a {@link DocumentAttachment}'s extracted content as a labeled plain-text
 * block for inline delivery. Used by every provider for text-carrying documents,
 * and as the fallback for providers without a native document block. Prefixes the
 * filename so the model can attribute the content, and — when the content was
 * capped — points the agent at the staged full file.
 */
declare function formatDocumentText(att: DocumentAttachment): string;

/** Normalized token/cost usage. Fields are optional because providers differ. */
interface Usage {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
    /** Model context window size in tokens, when reported. */
    contextWindow?: number;
    /** Session cost in USD. Claude reports this; Codex currently does not. */
    costUsd?: number;
}
/** Information about the authenticated account behind a provider. */
interface AccountInfo {
    email?: string;
    organization?: string;
    /** e.g. 'pro' | 'max' | 'team' | 'enterprise' for subscription accounts. */
    subscriptionType?: string;
    /** Where the credential came from, e.g. 'user' | 'oauth' | 'apiKey'. */
    apiKeySource?: string;
    /** Active auth backend, e.g. 'firstParty' | 'gateway' | 'thirdParty'. */
    backend?: string;
}
/** Status of a configured MCP server — both at session init and after live CRUD. */
interface McpServerStatus {
    name: string;
    /** e.g. 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled' */
    status: string;
    /** Human-readable error string when status is 'failed'. */
    error?: string;
    /** Number of tools exposed by this server, when known. */
    toolCount?: number;
    /** Scope the server was added under, e.g. 'dynamic' | 'settings'. */
    scope?: string;
}
/**
 * Result returned by {@link AgentSession.setMcpServers} after applying a live
 * MCP server reconfiguration.
 */
interface McpSetServersResult {
    /** Names of servers that were newly connected. */
    added: string[];
    /** Names of servers that were disconnected and removed. */
    removed: string[];
    /** Per-server connection errors, keyed by server name. */
    errors: Record<string, string>;
}
/** One rolling usage window against a subscription rate limit. */
interface RateLimitWindow {
    /** Percentage of this window consumed, 0..100. */
    usedPercent: number;
    /** Length of the rolling window in minutes (e.g. 300 for a 5-hour window). */
    windowMinutes?: number;
    /** Epoch seconds at which the window resets, if known. */
    resetsAt?: number;
    /** Human label for the window, e.g. '5h' or 'weekly'. */
    label?: string;
}
/**
 * A snapshot of an account's subscription rate limits — the user's standard
 * 5-hour and weekly session windows. Providers that don't expose limits
 * (Claude's CLI today) return `undefined` from {@link AuthController.rateLimits}.
 */
interface RateLimits {
    /** Shorter rolling window (Codex's primary, typically 5-hour). */
    primary?: RateLimitWindow;
    /** Longer rolling window (Codex's secondary, typically weekly). */
    secondary?: RateLimitWindow;
    /** Claude Team premium's Sonnet-only weekly window, when exposed. */
    weeklySonnet?: RateLimitWindow;
    /** Pay-as-you-go credit balance, when the plan exposes one. */
    credits?: {
        hasCredits: boolean;
        unlimited: boolean;
        balance?: string;
    };
    /** Plan tier the limits apply to, e.g. 'plus' | 'pro' | 'team'. */
    planType?: string;
}

/**
 * Live context-window occupancy — "how full is the current conversation's
 * context window right now", the signal Claude Code's `/context` and Codex's
 * footer surface. Distinct from {@link Usage}, which is cumulative token/cost
 * accounting: occupancy is the size of the *most recent request's input*
 * (everything currently in the window) measured against the model's window.
 */
interface ContextWindow {
    /** Tokens currently occupying the window (the latest request's input side). */
    usedTokens: number;
    /** Total window size in tokens. Provider-reported when available, else a default. */
    maxTokens: number;
    /** `usedTokens / maxTokens` as a 0..100 percentage. */
    usedPercent: number;
}
/**
 * Resolve a model's context-window size from its id. Codex reports its real
 * window over the wire (so this is just a fallback there); Claude's CLI/SDK
 * don't, so Claude models fall through to the 200k default — matching what the
 * reference wrappers (claudito, AionUi) hardcode.
 */
declare function modelContextWindow(model?: string, fallback?: number): number;
/**
 * Build a {@link ContextWindow} from the tokens currently in the window. Prefers
 * a provider-reported window size; otherwise resolves one from the model id.
 * Returns `undefined` for non-positive token counts so callers can emit
 * unconditionally without guarding.
 */
declare function buildContextWindow(usedTokens: number, opts?: {
    model?: string;
    reportedWindow?: number | null;
}): ContextWindow | undefined;

/**
 * The unified, provider-agnostic event stream.
 *
 * Both the Claude Agent SDK message union and the Codex app-server
 * notifications are normalized into this single discriminated union, so a
 * consumer (the web UI, the live harness) handles one shape regardless of
 * backend. Permission requests are NOT in this union — they are a
 * request/response concern handled by the {@link PermissionHandler}.
 */
type RockyEvent = SessionInitEvent | TextDeltaEvent | ThinkingDeltaEvent | ToolCallStartEvent | ToolInputDeltaEvent | ToolCallEvent | ToolOutputDeltaEvent | ToolResultEvent | PlanEvent | TodoEvent | UsageEvent | ContextWindowEvent | SubagentEvent | CommandsChangedEvent | CompactBoundaryEvent | McpStatusEvent | TurnDiffEvent | WarningEvent | ResultEvent | ErrorEvent | RawEvent;
/** Emitted once when the backend session is ready. */
interface SessionInitEvent {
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
interface TextDeltaEvent {
    type: 'text_delta';
    text: string;
}
/** Incremental reasoning/thinking text. */
interface ThinkingDeltaEvent {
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
interface ToolCallStartEvent {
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
interface ToolInputDeltaEvent {
    type: 'tool_input_delta';
    /** Matches the {@link ToolCallStartEvent}/{@link ToolCallEvent} id. */
    id: string;
    /** A fragment of the raw input JSON (concatenate in arrival order). */
    delta: string;
}
/** The agent invoked a tool. */
interface ToolCallEvent {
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
interface ToolOutputDeltaEvent {
    type: 'tool_output_delta';
    /** Matches the {@link ToolCallEvent}/{@link ToolResultEvent} id. */
    id: string;
    /** A fragment of the tool's output (concatenate in arrival order). */
    delta: string;
}
/** The result of a previously-emitted tool call. */
interface ToolResultEvent {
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
interface PlanEvent {
    type: 'plan';
    entries: PlanEntry[];
}
interface PlanEntry {
    content: string;
    status?: 'pending' | 'in_progress' | 'completed';
}
/** A task checklist (Claude TodoWrite / Codex plan updates). */
interface TodoEvent {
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
interface UsageEvent {
    type: 'usage';
    usage: Usage;
}
/** Live context-window occupancy update (how full the window is right now). */
interface ContextWindowEvent {
    type: 'context';
    context: ContextWindow;
}
/** Lifecycle signal for a delegated subagent. */
interface SubagentEvent {
    type: 'subagent';
    phase: 'started' | 'update' | 'completed';
    agentId: string;
    name?: string;
    detail?: string;
}
/** The set of available slash commands changed. */
interface CommandsChangedEvent {
    type: 'commands_changed';
    slashCommands: string[];
}
/**
 * MCP server connection statuses changed on the live session — emitted after a
 * {@link AgentSession.setMcpServers} call succeeds, so the UI can update its
 * server list without polling.
 */
interface McpStatusEvent {
    type: 'mcp_status';
    servers: McpServerStatus[];
}
/** Conversation history was compacted. */
interface CompactBoundaryEvent {
    type: 'compact_boundary';
    reason?: string;
}
/**
 * The cumulative unified diff for the current turn (all file changes so far).
 * Emitted as the agent edits; the renderer shows one live "changes" view per turn.
 */
interface TurnDiffEvent {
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
interface WarningEvent {
    type: 'warning';
    message: string;
    /** Source class: guardian policy, API deprecation, config problem, or general. */
    kind: 'guardian' | 'deprecation' | 'config' | 'general';
    code?: string;
}
/** A turn finished. */
interface ResultEvent {
    type: 'result';
    subtype: 'success' | 'error' | 'interrupted';
    text?: string;
    usage?: Usage;
    durationMs?: number;
    numTurns?: number;
    isError: boolean;
}
/** An error surfaced by the backend. */
interface ErrorEvent {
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
interface RawEvent {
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
declare function isTransientRockyEvent(event: RockyEvent): boolean;

/** A tool invocation as seen on the wire, before provider-specific mapping. */
interface RawToolUse {
    id: string;
    name: string;
    input: unknown;
    parentToolUseId?: string;
}
/**
 * Convert a tool-use block into the most specific {@link RockyEvent}: Claude's
 * `TodoWrite` becomes a `todo`, `ExitPlanMode` becomes a `plan`, and everything
 * else a generic `tool_call`. Lets the UI render checklists/plans uniformly
 * across providers (Codex already emits these natively).
 */
declare function toolUseToEvent(tool: RawToolUse): RockyEvent;

/**
 * A request from the agent to perform an action that requires approval.
 *
 * This is the superset of Claude's `canUseTool` callback input and Codex's
 * approval / user-input server requests, so a single {@link PermissionHandler}
 * answers both backends.
 */
interface PermissionRequest {
    /** Stable id (Claude toolUseID / Codex request id). */
    id: string;
    /** What kind of approval is being asked for. */
    kind: 'tool' | 'command' | 'file_change' | 'user_input';
    /** Tool name (for `kind: 'tool'`) or a synthetic name for the action. */
    toolName: string;
    /** The tool input / command arguments. */
    input: unknown;
    /** Full human-readable prompt sentence rendered by the backend, if any. */
    title?: string;
    /** Short noun phrase suitable for a button label. */
    displayName?: string;
    /** Longer human-readable subtitle. */
    description?: string;
    /** Shell command, for `kind: 'command'`. */
    command?: string;
    /** Affected file paths, for `kind: 'file_change'`. */
    paths?: string[];
    /** Set when the request originates inside a subagent. */
    agentId?: string;
    /** Questions for `kind: 'user_input'`. */
    questions?: PermissionQuestion[];
    /** Backend-suggested rules for an "always allow" choice. */
    suggestions?: PermissionRuleSuggestion[];
    /**
     * True for a mid-turn privilege-ESCALATION request (Codex
     * `item/permissions/requestApproval` — additional network / filesystem access).
     * These must ALWAYS reach the user for an explicit decision: the policy layer
     * never auto-approves them, even under a full/auto-approve mode or an allowlist,
     * because silently widening the sandbox is exactly what the human-in-the-loop
     * escalation gate exists to prevent.
     */
    escalation?: boolean;
}
interface PermissionQuestion {
    id?: string;
    question: string;
    options: {
        label: string;
        description?: string;
    }[];
    multiSelect?: boolean;
}
interface PermissionRuleSuggestion {
    toolName: string;
    ruleContent?: string;
    behavior?: 'allow' | 'deny' | 'ask';
}
/** The decision returned for a {@link PermissionRequest}. */
type PermissionDecision = {
    behavior: 'allow';
    /** `'always'` persists a rule so future matching calls auto-allow. */
    scope?: 'once' | 'always';
    /** Replace the tool input before it runs (e.g. AskUserQuestion answers). */
    updatedInput?: Record<string, unknown>;
    /** Rules to persist when `scope: 'always'`. */
    rememberRules?: PermissionRuleSuggestion[];
} | {
    behavior: 'deny';
    /** Message shown to the model explaining the denial. */
    message?: string;
    /** Abort the whole turn rather than just declining this call. */
    interrupt?: boolean;
};
type PermissionHandler = (req: PermissionRequest) => Promise<PermissionDecision> | PermissionDecision;
/** Default handler used when none is supplied: deny everything that asks. */
declare const denyAll: PermissionHandler;

interface AuthStatus {
    authenticated: boolean;
    method?: 'subscription' | 'apiKey' | 'token' | 'unknown';
    account?: AccountInfo;
    /** Human-readable detail (e.g. raw CLI status output). */
    detail?: string;
}
/** Login mechanisms a provider's {@link AuthController} can drive. */
type LoginMethod = 'apiKey' | 'deviceCode' | 'browser';
interface LoginOptions {
    /**
     * Which mechanism to use. Defaults to the provider's preferred interactive
     * flow (device-code for Codex, browser for Claude subscription).
     */
    method?: LoginMethod;
}
/**
 * The result of starting a login. The caller (UI) acts on `kind`:
 * - `url`: show `url` (and `verificationCode` if present). The user opens it and
 *   authorizes; the flow completes asynchronously — poll {@link AuthController.status}
 *   or await {@link AuthController.awaitLogin}. `loginId` correlates the pending login.
 * - `browser`: the provider opened the system browser itself; there is nothing to
 *   display. Completion is detected by polling status / {@link AuthController.awaitLogin}.
 * - `apiKey`: the caller must collect a key and call {@link AuthController.setApiKey}.
 * - `complete`: already authenticated; nothing more to do.
 */
type LoginStart = {
    kind: 'url';
    url: string;
    instructions?: string;
    verificationCode?: string;
    loginId?: string;
} | {
    kind: 'browser';
    instructions?: string;
} | {
    kind: 'apiKey';
    instructions?: string;
} | {
    kind: 'complete';
    status: AuthStatus;
};
/**
 * Orchestrates a provider's own login on the user's machine. rocky-proxy never
 * stores credentials itself — it drives the CLI/backend login and reads its
 * status, so the UI can present a full login flow without the user touching the CLI.
 */
interface AuthController {
    status(): Promise<AuthStatus>;
    startLogin(options?: LoginOptions): Promise<LoginStart>;
    /**
     * Block until an in-flight `url`/`browser` login finishes (success or failure),
     * resolving with the resulting status. `loginId` targets a specific pending
     * login when the provider issued one. Implementations may poll or wait on a
     * backend completion signal; honor `signal` to abort the wait.
     */
    awaitLogin(loginId?: string, signal?: AbortSignal): Promise<AuthStatus>;
    /** Abandon an in-flight `url`/`browser` login. */
    cancelLogin(loginId?: string): Promise<void>;
    /** Authenticate with an API key. */
    setApiKey(key: string): Promise<AuthStatus>;
    /** Current subscription rate limits, if the provider exposes them. */
    rateLimits(): Promise<RateLimits | undefined>;
    logout(): Promise<void>;
}

type ProviderId = 'claude' | 'claude-cli' | 'codex' | (string & {});
/** What a provider can do, so the UI can adapt without backend-specific checks. */
interface ProviderCapabilities {
    /** Emits incremental text/thinking deltas (vs. whole blocks). */
    streamingDeltas: boolean;
    mcp: boolean;
    /** Skills are usable with this provider at all (surfaced in the UI). */
    skills: boolean;
    /**
     * The provider consumes referenced skills as NATIVE {@link MessageInput.skills}
     * items (Codex `skill` UserInput) rather than as injected `<skill>` text. When
     * true, the send path delivers resolved skills structurally and text-injects
     * only the ones that don't resolve to a native item. When false (the default,
     * and every provider today until Codex native skills are live-verified), skills
     * are always delivered as injected text. Distinct from {@link skills}, which
     * only means "skills are usable at all".
     */
    nativeSkills: boolean;
    subagents: boolean;
    /** Reports usage in USD (Claude yes, Codex no). */
    cost: boolean;
    fork: boolean;
    /** Login mechanisms the provider's AuthController can drive in-app. */
    loginMethods: LoginMethod[];
    /** Exposes subscription rate-limit windows (Codex yes, Claude no). */
    rateLimits: boolean;
    /** Supports runtime reasoning-effort switching via setEffort() (Codex yes; Claude paths session-start only). */
    reasoningEffort: boolean;
    /** Claude-CLI can return a per-segment context breakdown (system/tools/MCP/messages). */
    contextBreakdown: boolean;
    /**
     * Supports adding/removing MCP servers on a live session via
     * {@link AgentSession.setMcpServers} / {@link AgentSession.mcpStatus}.
     * True for both Claude paths (Agent SDK + direct CLI); false for Codex (config-file driven).
     */
    mcpRuntime: boolean;
    /**
     * {@link AgentSession.send} accepts {@link ImageAttachment} inline images.
     * True for both Claude paths (which map to native `image` content blocks);
     * verify-needed for Codex (depends on app-server protocol version).
     */
    imageInput: boolean;
    /**
     * Forking a thread produces a NEW backend session that retains the source
     * thread's real history (Codex `thread/fork`), via {@link AgentSession.fork}.
     * When false, Rocky's app-side transcript-clone fork is used instead.
     */
    nativeFork: boolean;
    /**
     * The native fork resumes a CWD-SCOPED transcript rather than a backend-addressable
     * thread — so the fork target MUST run in the same working directory as the source.
     * True for claude-cli (`--resume <id>` reads `~/.claude/projects/<cwd-slug>/<id>.jsonl`);
     * false for Codex (`thread/fork` is an app-server RPC over a cwd-independent, symlinked
     * thread store). When true, callers must fall back to the transcript-clone fork if the
     * fork lands in a different cwd (e.g. a new worktree). Meaningless when {@link nativeFork}
     * is false.
     */
    nativeForkCwdScoped: boolean;
    /** Supports rewinding history by N turns via {@link AgentSession.rollback} (Codex). */
    rollback: boolean;
    /** Supports a manual context-compaction trigger via {@link AgentSession.compact} (Codex). */
    compact: boolean;
}
/** Callbacks the caller supplies for a session's bidirectional channels. */
interface SessionHandlers {
    /** Answers approval / user-input requests. Defaults to deny-all if omitted. */
    onPermission?: PermissionHandler;
}
/**
 * A live conversation with one backend. Created via {@link AgentProvider.createSession}.
 *
 * The session is long-lived (streaming-input model): consume {@link events},
 * call {@link send} to start/continue turns, and {@link close} when done.
 */
interface AgentSession {
    /** Backend session/thread id. Undefined until the `session_init` event. */
    readonly id: string | undefined;
    readonly provider: ProviderId;
    /** The unified event stream. Single consumer. */
    readonly events: AsyncIterable<RockyEvent>;
    /**
     * Queue a user message; starts a turn if one is not already running.
     * Accepts a plain string or a {@link MessageInput} with inline image attachments.
     */
    send(input: SendInput): void;
    /**
     * Interrupt the active turn, then send a new message (steering).
     * Accepts a plain string or a {@link MessageInput} with inline image attachments.
     */
    steer(input: SendInput): Promise<void>;
    /** Interrupt the active turn. */
    interrupt(): Promise<void>;
    setModel(model?: string): Promise<void>;
    setPermissionMode(mode: PermissionMode): Promise<void>;
    /** Set the reasoning effort (runtime for Codex; session-start only for Claude paths). */
    setEffort(effort?: ReasoningEffort): Promise<void>;
    /**
     * Add/remove/reconfigure MCP servers on the live session. The given map is the
     * desired set of *dynamically-managed* servers — settings-file servers are
     * unaffected. Pass `{}` to remove all dynamic servers. Emits an `mcp_status`
     * event after applying. Optional: only available when `capabilities().mcpRuntime`
     * is true; throws for providers that don't support runtime MCP management.
     */
    setMcpServers?(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
    /**
     * Current live status of all MCP servers (settings-file + dynamic). Optional;
     * only available when `capabilities().mcpRuntime` is true.
     */
    mcpStatus?(): Promise<McpServerStatus[]>;
    /** Latest known usage for the session, if available. */
    usage(): Promise<Usage | undefined>;
    account(): Promise<AccountInfo | undefined>;
    /**
     * The models this backend currently offers, queried live from the harness
     * (Codex `model/list`, Claude `supportedModels()`, …). Optional: backends that
     * can't enumerate models omit it, and callers fall back to a curated list.
     */
    listModels?(): Promise<ModelDescriptor[]>;
    /**
     * Fork this thread into a NEW backend thread that keeps the source thread's real
     * history, returning the new **thread id** (a resume target — NOT a Rocky session
     * id). The caller turns it into an addressable session by starting a session that
     * resumes this thread id. Optional — only when `capabilities().nativeFork` is true
     * (Codex `thread/fork`); Claude paths omit it and Rocky falls back to its app-side
     * transcript-clone fork.
     */
    fork?(): Promise<{
        threadId: string;
    }>;
    /**
     * Roll the thread's history back by `numTurns` (>= 1). Optional — only when
     * `capabilities().rollback` is true (Codex `thread/rollback`). NOTE: this changes
     * history only; the caller is responsible for reverting local file changes.
     * CAVEAT: the `numTurns` unit is component-ambiguous in the Codex app-server
     * (raw Turn objects vs. visible user messages) and the RPC is deprecated on
     * Codex `main` — do not build UI that assumes "N visible messages".
     */
    rollback?(numTurns: number): Promise<void>;
    /**
     * Trigger a manual context compaction. Optional — only when
     * `capabilities().compact` is true (Codex `thread/compact/start`). Async: the
     * request returns immediately; completion streams as a `contextCompaction` item
     * (`item/started` → `item/completed`), not the deprecated `thread/compacted`.
     */
    compact?(): Promise<void>;
    /** Tear down the backend process/connection. */
    close(): Promise<void>;
}
/** A backend integration (Claude, Codex, …). Registered with the SDK facade. */
interface AgentProvider {
    readonly id: ProviderId;
    readonly auth: AuthController;
    capabilities(): ProviderCapabilities;
    /** True if the backend CLI/binary is installed and runnable. */
    isAvailable(): Promise<boolean>;
    createSession(options: SessionOptions, handlers?: SessionHandlers): Promise<AgentSession>;
    /**
     * True when the provider can create live {@link AgentSession}s. Snapshot-only
     * providers (auth/usage surfaces with no structured session protocol yet) set
     * this `false`; `undefined` is treated as session-capable for back-compat.
     */
    readonly sessionSupported?: boolean;
}
/** A normalized snapshot of a provider's availability and auth surface. */
interface ProviderSnapshot {
    id: ProviderId;
    available: boolean;
    sessionSupported: boolean;
    capabilities: ProviderCapabilities;
    auth: AuthStatus;
    rateLimits?: RateLimits;
}

/** Base error for all rocky-proxy failures, carrying a stable `code`. */
declare class RockyError extends Error {
    readonly code: string;
    constructor(message: string, code: string, options?: {
        cause?: unknown;
    });
}
/** The provider's CLI/backend is not installed or not on PATH. */
declare class ProviderUnavailableError extends RockyError {
    constructor(message: string, options?: {
        cause?: unknown;
    });
}
/** The user is not logged in and no credential is available. */
declare class NotAuthenticatedError extends RockyError {
    constructor(message: string, options?: {
        cause?: unknown;
    });
}
/** A transport-level failure talking to the backend (spawn, JSON-RPC, protocol). */
declare class TransportError extends RockyError {
    constructor(message: string, options?: {
        cause?: unknown;
    });
}

/**
 * Resolves the CLAUDE_CONFIG_DIR that should be passed when spawning claude.
 *
 * This mirrors the precedence in claude-profile.sh's `claude()` wrapper, which
 * only consults .default when CLAUDE_CONFIG_DIR is unset:
 *
 *   claude() { if [ -z "$CLAUDE_CONFIG_DIR" ]; then <read .default>; fi; ... }
 *
 * Priority:
 * 1. process.env.CLAUDE_CONFIG_DIR — the *active* profile, set by
 *    `claude-profile use <name>` for the current shell/session. This is what
 *    "currently using" means and it wins, exactly as the wrapper honors it.
 * 2. The .default profile — the fallback used only when no profile is active.
 *
 * A server launched from a shell with a profile active is therefore pinned to
 * that profile for its lifetime (correct: `use` is per-session). To run the
 * proxy under a different profile, launch it from a shell where that profile is
 * active, or with CLAUDE_CONFIG_DIR unset to inherit .default.
 */
declare function resolveClaudeConfigDir(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * Returns a merged env object with CLAUDE_CONFIG_DIR set to the resolved
 * claude-profiles profile. Merges `extra` on top of `base` (defaults to
 * process.env); when neither provides CLAUDE_CONFIG_DIR, injects the .default
 * profile so spawn()'d processes (which bypass the shell wrapper) still get one.
 *
 * If `extra` or `base` already carry an active CLAUDE_CONFIG_DIR, it is
 * preserved (see {@link resolveClaudeConfigDir} for precedence).
 * Safe to call when claude-profiles is not installed.
 */
declare function withClaudeProfile(extra?: NodeJS.ProcessEnv, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

/**
 * A single-consumer async queue that is also an `AsyncIterable`.
 *
 * Producers call {@link push}; a consumer iterates with `for await`. Used by the
 * adapters to turn a backend's push-style output into a pull-style event stream.
 * Backpressure is unbounded (events are buffered) — fine for agent output rates.
 */
declare class AsyncQueue<T> implements AsyncIterable<T> {
    private readonly values;
    private readonly waiters;
    private closed;
    private failure;
    push(value: T): void;
    /** Close the queue. Pending and future iterations end after buffered values drain. */
    close(): void;
    /** Close the queue with an error that rejects the consumer's iteration. */
    fail(error: unknown): void;
    [Symbol.asyncIterator](): AsyncIterator<T>;
}

export { type AccountInfo, type AgentDefinition, type AgentProvider, type AgentSession, AsyncQueue, type Attachment, type AuthController, type AuthStatus, type CommandsChangedEvent, type CompactBoundaryEvent, type ContextWindow, type ContextWindowEvent, type DocumentAttachment, type ErrorEvent, type FileReference, type ImageAttachment, type LoginMethod, type LoginOptions, type LoginStart, type McpServerConfig, type McpServerStatus, type McpSetServersResult, type McpStatusEvent, type MessageInput, type ModelDescriptor, NotAuthenticatedError, type PermissionDecision, type PermissionHandler, type PermissionMode, type PermissionQuestion, type PermissionRequest, type PermissionRuleSuggestion, type PlanEntry, type PlanEvent, type ProviderCapabilities, type ProviderId, type ProviderSnapshot, ProviderUnavailableError, type RateLimitWindow, type RateLimits, type RawEvent, type RawToolUse, type ReasoningEffort, type ResultEvent, RockyError, type RockyEvent, type SendInput, type SessionHandlers, type SessionInitEvent, type SessionOptions, type SkillReference, type SubagentEvent, type TextDeltaEvent, type ThinkingDeltaEvent, type TodoEvent, type ToolCallEvent, type ToolCallStartEvent, type ToolInputDeltaEvent, type ToolOutputDeltaEvent, type ToolResultEvent, TransportError, type TurnDiffEvent, type Usage, type UsageEvent, type WarningEvent, buildContextWindow, denyAll, formatDocumentText, isTransientRockyEvent, modelContextWindow, resolveClaudeConfigDir, toMessageInput, toolUseToEvent, withClaudeProfile };
