import { AuthController, AuthStatus, LoginOptions, LoginStart, RateLimits, AgentProvider, ProviderCapabilities, SessionOptions, SessionHandlers, AgentSession, PermissionHandler, RockyEvent, SendInput, ReasoningEffort as ReasoningEffort$2, PermissionMode, Usage, AccountInfo, ModelDescriptor } from '@rocky-proxy/core';

type AmazonBedrockCredentialSource = "codexManaged" | "awsManaged";

type PlanType = "free" | "go" | "plus" | "pro" | "prolite" | "team" | "self_serve_business_usage_based" | "business" | "enterprise_cbp_usage_based" | "enterprise" | "edu" | "unknown";

type Account$1 = {
    "type": "apiKey";
} | {
    "type": "chatgpt";
    email: string | null;
    planType: PlanType;
} | {
    "type": "amazonBedrock";
    credentialSource: AmazonBedrockCredentialSource;
};

type AccountLoginCompletedNotification$1 = {
    loginId: string | null;
    success: boolean;
    error: string | null;
};

type CreditsSnapshot$1 = {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string | null;
};

type RateLimitReachedType = "rate_limit_reached" | "workspace_owner_credits_depleted" | "workspace_member_credits_depleted" | "workspace_owner_usage_limit_reached" | "workspace_member_usage_limit_reached";

type RateLimitWindow = {
    usedPercent: number;
    windowDurationMins: number | null;
    resetsAt: number | null;
};

type SpendControlLimitSnapshot = {
    limit: string;
    used: string;
    remainingPercent: number;
    resetsAt: number;
};

type RateLimitSnapshot$1 = {
    limitId: string | null;
    limitName: string | null;
    primary: RateLimitWindow | null;
    secondary: RateLimitWindow | null;
    credits: CreditsSnapshot$1 | null;
    individualLimit: SpendControlLimitSnapshot | null;
    planType: PlanType | null;
    rateLimitReachedType: RateLimitReachedType | null;
};

/**
 * Sparse rolling rate-limit update.
 *
 * Clients should merge available values into the most recent `account/rateLimits/read` response
 * or refetch that snapshot. Nullable account metadata may be unavailable in a rolling update and
 * does not clear a previously observed value.
 */
type AccountRateLimitsUpdatedNotification = {
    rateLimits: RateLimitSnapshot$1;
};

/**
 * Authentication mode for OpenAI-backed providers.
 */
type AuthMode$1 = "apikey" | "chatgpt" | "chatgptAuthTokens" | "agentIdentity" | "personalAccessToken" | "bedrockApiKey";

type AccountUpdatedNotification = {
    authMode: AuthMode$1 | null;
    planType: PlanType | null;
};

type ActivePermissionProfile = {
    /**
     * Identifier from `default_permissions` or the implicit built-in default,
     * such as `:workspace` or a user-defined `[permissions.<id>]` profile.
     */
    id: string;
    /**
     * Parent profile identifier from the selected permissions profile's
     * `extends` setting, when present.
     */
    extends: string | null;
};

type AddCreditsNudgeCreditType = "credits" | "usage_limit";

/**
 * A UTF-8 path for preserving raw path compatibility at the app-server API
 * boundary while Codex migrates to [`PathUri`].
 *
 * Supports storing arbitrary strings read from the API and converting to and
 * from [`PathUri`] using an explicitly selected native path convention.
 *
 * When converting from [`PathUri`], "native" refers to the supplied
 * [`PathConvention`], which may be foreign to the operating system running
 * this process. The inner string is private so path-producing code must use a
 * path conversion method instead of bypassing the intended conversion
 * boundary. Non-UTF-8 paths are converted to UTF-8 lossily because this API
 * value is serialized as a JSON string.
 *
 * Deserialization accepts any UTF-8 string without interpreting or validating
 * it. That unrestricted construction path is intentionally available only to
 * serde: Codex-internal code cannot construct this type directly from a raw
 * `String` and is instead encouraged to convert through [`PathUri`] or
 * [`AbsolutePathBuf`]. Relative path text remains valid until an operation
 * such as [`Self::to_path_uri`] requires an absolute path.
 */
type LegacyAppPathString = string;

type FileSystemAccessMode = "read" | "write" | "deny";

type FileSystemSpecialPath = {
    "kind": "root";
} | {
    "kind": "minimal";
} | {
    "kind": "project_roots";
    subpath: string | null;
} | {
    "kind": "tmpdir";
} | {
    "kind": "slash_tmp";
} | {
    "kind": "unknown";
    path: string;
    subpath: string | null;
};

type FileSystemPath = {
    "type": "path";
    path: LegacyAppPathString;
} | {
    "type": "glob_pattern";
    pattern: string;
} | {
    "type": "special";
    value: FileSystemSpecialPath;
};

type FileSystemSandboxEntry = {
    path: FileSystemPath;
    access: FileSystemAccessMode;
};

type AdditionalFileSystemPermissions = {
    /**
     * This will be removed in favor of `entries`.
     */
    read: Array<LegacyAppPathString> | null;
    /**
     * This will be removed in favor of `entries`.
     */
    write: Array<LegacyAppPathString> | null;
    globScanMaxDepth?: number;
    entries?: Array<FileSystemSandboxEntry>;
};

type AdditionalNetworkPermissions = {
    enabled: boolean | null;
};

type AgentMessageDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
};

type JsonValue = number | string | boolean | Array<JsonValue> | {
    [key in string]?: JsonValue;
} | null;

/**
 * EXPERIMENTAL - app metadata returned by app-list APIs.
 */
type AppBranding = {
    category: string | null;
    developer: string | null;
    website: string | null;
    privacyPolicy: string | null;
    termsOfService: string | null;
    isDiscoverableApp: boolean;
};

type AppReview = {
    status: string;
};

type AppScreenshot = {
    url: string | null;
    fileId: string | null;
    userPrompt: string;
};

type AppMetadata = {
    review: AppReview | null;
    categories: Array<string> | null;
    subCategories: Array<string> | null;
    seoDescription: string | null;
    screenshots: Array<AppScreenshot> | null;
    developer: string | null;
    version: string | null;
    versionId: string | null;
    versionNotes: string | null;
    firstPartyType: string | null;
    firstPartyRequiresInstall: boolean | null;
    showInComposerWhenUnlinked: boolean | null;
};

/**
 * EXPERIMENTAL - app metadata returned by app-list APIs.
 */
type AppInfo = {
    id: string;
    name: string;
    description: string | null;
    logoUrl: string | null;
    logoUrlDark: string | null;
    distributionChannel: string | null;
    branding: AppBranding | null;
    appMetadata: AppMetadata | null;
    labels: {
        [key in string]?: string;
    } | null;
    installUrl: string | null;
    isAccessible: boolean;
    /**
     * Whether this app is enabled in config.toml.
     * Example:
     * ```toml
     * [apps.bad_app]
     * enabled = false
     * ```
     */
    isEnabled: boolean;
    pluginDisplayNames: Array<string>;
};

/**
 * EXPERIMENTAL - notification emitted when the app list changes.
 */
type AppListUpdatedNotification = {
    data: Array<AppInfo>;
};

/**
 * Configures who approval requests are routed to for review. Examples
 * include sandbox escapes, blocked network access, MCP approval prompts, and
 * ARC escalations. Defaults to `user`. `auto_review` uses a carefully
 * prompted subagent to gather relevant context and apply a risk-based
 * decision framework before approving or denying the request.
 */
type ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent";

/**
 * EXPERIMENTAL - list available apps/connectors.
 */
type AppsListParams = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to a reasonable server-side value.
     */
    limit?: number | null;
    /**
     * Optional thread id used to evaluate app feature gating from that thread's config.
     */
    threadId?: string | null;
    /**
     * When true, bypass app caches and fetch the latest data from sources.
     */
    forceRefetch?: boolean;
};

type AskForApproval$1 = "untrusted" | "on-failure" | "on-request" | {
    "granular": {
        sandbox_approval: boolean;
        rules: boolean;
        skill_approval: boolean;
        request_permissions: boolean;
        mcp_elicitations: boolean;
    };
} | "never";

/**
 * [UNSTABLE] Source that produced a terminal approval auto-review decision.
 */
type AutoReviewDecisionSource = "agent";

type ByteRange = {
    start: number;
    end: number;
};

type CancelLoginAccountParams$1 = {
    loginId: string;
};

type CancelLoginAccountStatus = "canceled" | "notFound";

type CancelLoginAccountResponse = {
    status: CancelLoginAccountStatus;
};

type NonSteerableTurnKind = "review" | "compact";

/**
 * This translation layer make sure that we expose codex error code in camel case.
 *
 * When an upstream HTTP status is available (for example, from the Responses API or a provider),
 * it is forwarded in `httpStatusCode` on the relevant `codexErrorInfo` variant.
 */
type CodexErrorInfo = "contextWindowExceeded" | "usageLimitExceeded" | "serverOverloaded" | "cyberPolicy" | {
    "httpConnectionFailed": {
        httpStatusCode: number | null;
    };
} | {
    "responseStreamConnectionFailed": {
        httpStatusCode: number | null;
    };
} | "internalServerError" | "unauthorized" | "badRequest" | "threadRollbackFailed" | "sandboxError" | {
    "responseStreamDisconnected": {
        httpStatusCode: number | null;
    };
} | {
    "responseTooManyFailedAttempts": {
        httpStatusCode: number | null;
    };
} | {
    "activeTurnNotSteerable": {
        turnKind: NonSteerableTurnKind;
    };
} | "other";

type CollabAgentStatus = "pendingInit" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "notFound";

type CollabAgentState = {
    status: CollabAgentStatus;
    message: string | null;
};

type CollabAgentTool = "spawnAgent" | "sendInput" | "resumeAgent" | "wait" | "closeAgent";

type CollabAgentToolCallStatus = "inProgress" | "completed" | "failed";

/**
 * Initial collaboration mode to use when the TUI starts.
 */
type ModeKind = "plan" | "default";

/**
 * See https://platform.openai.com/docs/guides/reasoning?api-mode=responses#get-started-with-reasoning
 */
type ReasoningEffort$1 = string;

/**
 * A path that is guaranteed to be absolute and normalized (though it is not
 * guaranteed to be canonicalized or exist on the filesystem).
 *
 * IMPORTANT: When deserializing an `AbsolutePathBuf`, a base path must be set
 * using [AbsolutePathBufGuard::new]. If no base path is set, the
 * deserialization will fail unless the path being deserialized is already
 * absolute.
 */
type AbsolutePathBuf = string;

type CommandAction$1 = {
    "type": "read";
    command: string;
    name: string;
    path: AbsolutePathBuf;
} | {
    "type": "listFiles";
    command: string;
    path: string | null;
} | {
    "type": "search";
    command: string;
    query: string | null;
    path: string | null;
} | {
    "type": "unknown";
    command: string;
};

/**
 * Stream label for `command/exec/outputDelta` notifications.
 */
type CommandExecOutputStream = "stdout" | "stderr";

/**
 * Base64-encoded output chunk emitted for a streaming `command/exec` request.
 *
 * These notifications are connection-scoped. If the originating connection
 * closes, the server terminates the process.
 */
type CommandExecOutputDeltaNotification = {
    /**
     * Client-supplied, connection-scoped `processId` from the original
     * `command/exec` request.
     */
    processId: string;
    /**
     * Output stream for this chunk.
     */
    stream: CommandExecOutputStream;
    /**
     * Base64-encoded output bytes.
     */
    deltaBase64: string;
    /**
     * `true` on the final streamed chunk for a stream when `outputBytesCap`
     * truncated later output on that stream.
     */
    capReached: boolean;
};

/**
 * PTY size in character cells for `command/exec` PTY sessions.
 */
type CommandExecTerminalSize = {
    /**
     * Terminal height in character cells.
     */
    rows: number;
    /**
     * Terminal width in character cells.
     */
    cols: number;
};

type NetworkAccess = "restricted" | "enabled";

type SandboxPolicy = {
    "type": "dangerFullAccess";
} | {
    "type": "readOnly";
    networkAccess: boolean;
} | {
    "type": "externalSandbox";
    networkAccess: NetworkAccess;
} | {
    "type": "workspaceWrite";
    writableRoots: Array<AbsolutePathBuf>;
    networkAccess: boolean;
    excludeTmpdirEnvVar: boolean;
    excludeSlashTmp: boolean;
};

/**
 * Run a standalone command (argv vector) in the server sandbox without
 * creating a thread or turn.
 *
 * The final `command/exec` response is deferred until the process exits and is
 * sent only after all `command/exec/outputDelta` notifications for that
 * connection have been emitted.
 */
type CommandExecParams = {
    command: Array<string>; /**
     * Optional client-supplied, connection-scoped process id.
     *
     * Required for `tty`, `streamStdin`, `streamStdoutStderr`, and follow-up
     * `command/exec/write`, `command/exec/resize`, and
     * `command/exec/terminate` calls. When omitted, buffered execution gets an
     * internal id that is not exposed to the client.
     */
    processId?: string | null; /**
     * Enable PTY mode.
     *
     * This implies `streamStdin` and `streamStdoutStderr`.
     */
    tty?: boolean; /**
     * Allow follow-up `command/exec/write` requests to write stdin bytes.
     *
     * Requires a client-supplied `processId`.
     */
    streamStdin?: boolean; /**
     * Stream stdout/stderr via `command/exec/outputDelta` notifications.
     *
     * Streamed bytes are not duplicated into the final response and require a
     * client-supplied `processId`.
     */
    streamStdoutStderr?: boolean; /**
     * Optional per-stream stdout/stderr capture cap in bytes.
     *
     * When omitted, the server default applies. Cannot be combined with
     * `disableOutputCap`.
     */
    outputBytesCap?: number | null; /**
     * Disable stdout/stderr capture truncation for this request.
     *
     * Cannot be combined with `outputBytesCap`.
     */
    disableOutputCap?: boolean; /**
     * Disable the timeout entirely for this request.
     *
     * Cannot be combined with `timeoutMs`.
     */
    disableTimeout?: boolean; /**
     * Optional timeout in milliseconds.
     *
     * When omitted, the server default applies. Cannot be combined with
     * `disableTimeout`.
     */
    timeoutMs?: number | null; /**
     * Optional working directory. Defaults to the server cwd.
     */
    cwd?: string | null; /**
     * Optional environment overrides merged into the server-computed
     * environment.
     *
     * Matching names override inherited values. Set a key to `null` to unset
     * an inherited variable.
     */
    env?: {
        [key in string]?: string | null;
    } | null; /**
     * Optional initial PTY size in character cells. Only valid when `tty` is
     * true.
     */
    size?: CommandExecTerminalSize | null; /**
     * Optional sandbox policy for this command.
     *
     * Uses the same shape as thread/turn execution sandbox configuration and
     * defaults to the user's configured policy when omitted. Cannot be
     * combined with `permissionProfile`.
     */
    sandboxPolicy?: SandboxPolicy | null;
};

/**
 * Resize a running PTY-backed `command/exec` session.
 */
type CommandExecResizeParams = {
    /**
     * Client-supplied, connection-scoped `processId` from the original
     * `command/exec` request.
     */
    processId: string;
    /**
     * New PTY size in character cells.
     */
    size: CommandExecTerminalSize;
};

/**
 * Terminate a running `command/exec` session.
 */
type CommandExecTerminateParams = {
    /**
     * Client-supplied, connection-scoped `processId` from the original
     * `command/exec` request.
     */
    processId: string;
};

/**
 * Write stdin bytes to a running `command/exec` session, close stdin, or
 * both.
 */
type CommandExecWriteParams = {
    /**
     * Client-supplied, connection-scoped `processId` from the original
     * `command/exec` request.
     */
    processId: string;
    /**
     * Optional base64-encoded stdin bytes to write.
     */
    deltaBase64?: string | null;
    /**
     * Close stdin after writing `deltaBase64`, if present.
     */
    closeStdin?: boolean;
};

type CommandExecutionOutputDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
};

type NetworkApprovalProtocol = "http" | "https" | "socks5Tcp" | "socks5Udp";

type CommandExecutionSource$1 = "agent" | "userShell" | "unifiedExecStartup" | "unifiedExecInteraction";

type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined";

type CommandMigration = {
    name: string;
};

/**
 * A summary of the reasoning performed by the model. This can be useful for
 * debugging and understanding the model's reasoning process.
 * See https://platform.openai.com/docs/guides/reasoning?api-mode=responses#reasoning-summaries
 */
type ReasoningSummary = "auto" | "concise" | "detailed" | "none";

type SandboxMode$1 = "read-only" | "workspace-write" | "danger-full-access";

type MergeStrategy = "replace" | "upsert";

type ConfigEdit = {
    keyPath: string;
    value: JsonValue;
    mergeStrategy: MergeStrategy;
};

type ConfigBatchWriteParams = {
    edits: Array<ConfigEdit>;
    /**
     * Path to the config file to write; defaults to the user's `config.toml` when omitted.
     */
    filePath?: string | null;
    expectedVersion?: string | null;
    /**
     * When true, hot-reload the updated user config into all loaded threads after writing.
     */
    reloadUserConfig?: boolean;
};

type ConfigReadParams = {
    includeLayers?: boolean;
    /**
     * Optional working directory to resolve project config layers. If specified,
     * return the effective config as seen from that directory (i.e., including any
     * project layers between `cwd` and the project/repo root).
     */
    cwd?: string | null;
};

type WindowsSandboxSetupMode = "elevated" | "unelevated";

type ConfigValueWriteParams = {
    keyPath: string;
    value: JsonValue;
    mergeStrategy: MergeStrategy;
    /**
     * Path to the config file to write; defaults to the user's `config.toml` when omitted.
     */
    filePath?: string | null;
    expectedVersion?: string | null;
};

type TextPosition = {
    /**
     * 1-based line number.
     */
    line: number;
    /**
     * 1-based column number (in Unicode scalar values).
     */
    column: number;
};

type TextRange = {
    start: TextPosition;
    end: TextPosition;
};

type ConfigWarningNotification = {
    /**
     * Concise summary of the warning.
     */
    summary: string;
    /**
     * Optional extra guidance or error details.
     */
    details: string | null;
    /**
     * Optional path to the config file that triggered the warning.
     */
    path?: string;
    /**
     * Optional range for the error location inside the config file.
     */
    range?: TextRange;
};

type ConsumeAccountRateLimitResetCreditParams = {
    /**
     * Identifies one logical reset attempt. A UUID is recommended; reuse the same value when
     * retrying that attempt.
     */
    idempotencyKey: string;
};

/**
 * Deprecated: Use `ContextCompaction` item type instead.
 */
type ContextCompactedNotification = {
    threadId: string;
    turnId: string;
};

type DeprecationNoticeNotification = {
    /**
     * Concise summary of what is deprecated.
     */
    summary: string;
    /**
     * Optional extra guidance, such as migration steps or rationale.
     */
    details: string | null;
};

type DynamicToolCallOutputContentItem$1 = {
    "type": "inputText";
    text: string;
} | {
    "type": "inputImage";
    imageUrl: string;
};

type DynamicToolCallStatus = "inProgress" | "completed" | "failed";

type TurnError = {
    message: string;
    codexErrorInfo: CodexErrorInfo | null;
    additionalDetails: string | null;
};

type ErrorNotification = {
    error: TurnError;
    willRetry: boolean;
    threadId: string;
    turnId: string;
};

type ExperimentalFeatureEnablementSetParams = {
    /**
     * Process-wide runtime feature enablement keyed by canonical feature name.
     *
     * Only named features are updated. Omitted features are left unchanged.
     * Send an empty map for a no-op.
     */
    enablement: {
        [key in string]?: boolean;
    };
};

type ExperimentalFeatureListParams = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to a reasonable server-side value.
     */
    limit?: number | null;
    /**
     * Optional loaded thread id. Pass this when showing feature state for an
     * existing thread so enablement is computed from that thread's refreshed
     * config, including project-local config for the thread's cwd.
     */
    threadId?: string | null;
};

type ExternalAgentConfigDetectParams = {
    /**
     * If true, include detection under the user's home directory.
     */
    includeHome?: boolean;
    /**
     * Zero or more working directories to include for repo-scoped detection.
     */
    cwds?: Array<string> | null;
};

type ExternalAgentConfigMigrationItemType = "AGENTS_MD" | "CONFIG" | "SKILLS" | "PLUGINS" | "MCP_SERVER_CONFIG" | "SUBAGENTS" | "HOOKS" | "COMMANDS" | "SESSIONS";

type HookMigration = {
    name: string;
};

type McpServerMigration = {
    name: string;
};

type PluginsMigration = {
    marketplaceName: string;
    pluginNames: Array<string>;
};

type SessionMigration = {
    path: string;
    cwd: string;
    title: string | null;
};

type SubagentMigration = {
    name: string;
};

type MigrationDetails = {
    plugins: Array<PluginsMigration>;
    sessions: Array<SessionMigration>;
    mcpServers: Array<McpServerMigration>;
    hooks: Array<HookMigration>;
    subagents: Array<SubagentMigration>;
    commands: Array<CommandMigration>;
};

type ExternalAgentConfigMigrationItem = {
    itemType: ExternalAgentConfigMigrationItemType;
    description: string;
    /**
     * Null or empty means home-scoped migration; non-empty means repo-scoped migration.
     */
    cwd: string | null;
    details: MigrationDetails | null;
};

type ExternalAgentConfigImportItemTypeFailure = {
    itemType: ExternalAgentConfigMigrationItemType;
    errorType: string | null;
    failureStage: string;
    message: string;
    cwd: string | null;
    source: string | null;
};

type ExternalAgentConfigImportItemTypeSuccess = {
    itemType: ExternalAgentConfigMigrationItemType;
    cwd: string | null;
    source: string | null;
    target: string | null;
};

type ExternalAgentConfigImportTypeResult = {
    itemType: ExternalAgentConfigMigrationItemType;
    successes: Array<ExternalAgentConfigImportItemTypeSuccess>;
    failures: Array<ExternalAgentConfigImportItemTypeFailure>;
};

type ExternalAgentConfigImportCompletedNotification = {
    importId: string;
    itemTypeResults: Array<ExternalAgentConfigImportTypeResult>;
};

type ExternalAgentConfigImportParams = {
    migrationItems: Array<ExternalAgentConfigMigrationItem>;
    /**
     * Source product that produced the migration items. Missing means unspecified.
     */
    source?: string | null;
};

type ExternalAgentConfigImportProgressNotification = {
    importId: string;
    itemTypeResults: Array<ExternalAgentConfigImportTypeResult>;
};

type FeedbackUploadParams = {
    classification: string;
    reason?: string | null;
    threadId?: string | null;
    includeLogs?: boolean;
    extraLogFiles?: Array<string> | null;
    tags?: {
        [key in string]?: string;
    } | null;
};

/**
 * Deprecated legacy notification for `apply_patch` textual output.
 *
 * The server no longer emits this notification.
 */
type FileChangeOutputDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
};

type PatchChangeKind = {
    "type": "add";
} | {
    "type": "delete";
} | {
    "type": "update";
    move_path: string | null;
};

type FileUpdateChange = {
    path: string;
    kind: PatchChangeKind;
    diff: string;
};

type FileChangePatchUpdatedNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    changes: Array<FileUpdateChange>;
};

/**
 * Filesystem watch notification emitted for `fs/watch` subscribers.
 */
type FsChangedNotification = {
    /**
     * Watch identifier previously provided to `fs/watch`.
     */
    watchId: string;
    /**
     * File or directory paths associated with this event.
     */
    changedPaths: Array<AbsolutePathBuf>;
};

/**
 * Copy a file or directory tree on the host filesystem.
 */
type FsCopyParams = {
    /**
     * Absolute source path.
     */
    sourcePath: AbsolutePathBuf;
    /**
     * Absolute destination path.
     */
    destinationPath: AbsolutePathBuf;
    /**
     * Required for directory copies; ignored for file copies.
     */
    recursive?: boolean;
};

/**
 * Create a directory on the host filesystem.
 */
type FsCreateDirectoryParams = {
    /**
     * Absolute directory path to create.
     */
    path: AbsolutePathBuf;
    /**
     * Whether parent directories should also be created. Defaults to `true`.
     */
    recursive?: boolean | null;
};

/**
 * Request metadata for an absolute path.
 */
type FsGetMetadataParams = {
    /**
     * Absolute path to inspect.
     */
    path: AbsolutePathBuf;
};

/**
 * List direct child names for a directory.
 */
type FsReadDirectoryParams = {
    /**
     * Absolute directory path to read.
     */
    path: AbsolutePathBuf;
};

/**
 * Read a file from the host filesystem.
 */
type FsReadFileParams = {
    /**
     * Absolute path to read.
     */
    path: AbsolutePathBuf;
};

/**
 * Remove a file or directory tree from the host filesystem.
 */
type FsRemoveParams = {
    /**
     * Absolute path to remove.
     */
    path: AbsolutePathBuf;
    /**
     * Whether directory removal should recurse. Defaults to `true`.
     */
    recursive?: boolean | null;
    /**
     * Whether missing paths should be ignored. Defaults to `true`.
     */
    force?: boolean | null;
};

/**
 * Stop filesystem watch notifications for a prior `fs/watch`.
 */
type FsUnwatchParams = {
    /**
     * Watch identifier previously provided to `fs/watch`.
     */
    watchId: string;
};

/**
 * Start filesystem watch notifications for an absolute path.
 */
type FsWatchParams = {
    /**
     * Connection-scoped watch identifier used for `fs/unwatch` and `fs/changed`.
     */
    watchId: string;
    /**
     * Absolute file or directory path to watch.
     */
    path: AbsolutePathBuf;
};

/**
 * Write a file on the host filesystem.
 */
type FsWriteFileParams = {
    /**
     * Absolute path to write.
     */
    path: AbsolutePathBuf;
    /**
     * File contents encoded as base64.
     */
    dataBase64: string;
};

type GetAccountParams = {
    /**
     * When `true`, requests a proactive token refresh before returning.
     *
     * In managed auth mode this triggers the normal refresh-token flow. In
     * external auth mode this flag is ignored. Clients should refresh tokens
     * themselves and call `account/login/start` with `chatgptAuthTokens`.
     */
    refreshToken?: boolean;
};

type RateLimitResetCreditsSummary = {
    availableCount: bigint;
};

type GetAccountRateLimitsResponse$1 = {
    /**
     * Backward-compatible single-bucket view; mirrors the historical payload.
     */
    rateLimits: RateLimitSnapshot$1;
    /**
     * Multi-bucket view keyed by metered `limit_id` (for example, `codex`).
     */
    rateLimitsByLimitId: {
        [key in string]?: RateLimitSnapshot$1;
    } | null;
    rateLimitResetCredits: RateLimitResetCreditsSummary | null;
};

type GetAccountResponse$1 = {
    account: Account$1 | null;
    requiresOpenaiAuth: boolean;
};

type GitInfo = {
    sha: string | null;
    branch: string | null;
    originUrl: string | null;
};

/**
 * [UNSTABLE] Lifecycle state for an approval auto-review.
 */
type GuardianApprovalReviewStatus = "inProgress" | "approved" | "denied" | "timedOut" | "aborted";

/**
 * [UNSTABLE] Risk level assigned by approval auto-review.
 */
type GuardianRiskLevel = "low" | "medium" | "high" | "critical";

/**
 * [UNSTABLE] Authorization level assigned by approval auto-review.
 */
type GuardianUserAuthorization = "unknown" | "low" | "medium" | "high";

/**
 * [UNSTABLE] Temporary approval auto-review payload used by
 * `item/autoApprovalReview/*` notifications. This shape is expected to change
 * soon.
 */
type GuardianApprovalReview = {
    status: GuardianApprovalReviewStatus;
    riskLevel: GuardianRiskLevel | null;
    userAuthorization: GuardianUserAuthorization | null;
    rationale: string | null;
};

type GuardianCommandSource = "shell" | "unifiedExec";

type RequestPermissionProfile = {
    network: AdditionalNetworkPermissions | null;
    fileSystem: AdditionalFileSystemPermissions | null;
};

type GuardianApprovalReviewAction = {
    "type": "command";
    source: GuardianCommandSource;
    command: string;
    cwd: AbsolutePathBuf;
} | {
    "type": "execve";
    source: GuardianCommandSource;
    program: string;
    argv: Array<string>;
    cwd: AbsolutePathBuf;
} | {
    "type": "applyPatch";
    cwd: AbsolutePathBuf;
    files: Array<AbsolutePathBuf>;
} | {
    "type": "networkAccess";
    target: string;
    host: string;
    protocol: NetworkApprovalProtocol;
    port: number;
} | {
    "type": "mcpToolCall";
    server: string;
    toolName: string;
    connectorId: string | null;
    connectorName: string | null;
    toolTitle: string | null;
} | {
    "type": "requestPermissions";
    reason: string | null;
    permissions: RequestPermissionProfile;
};

type GuardianWarningNotification = {
    /**
     * Thread target for the guardian warning.
     */
    threadId: string;
    /**
     * Concise guardian warning message for the user.
     */
    message: string;
};

type HookEventName = "preToolUse" | "permissionRequest" | "postToolUse" | "preCompact" | "postCompact" | "sessionStart" | "userPromptSubmit" | "subagentStart" | "subagentStop" | "stop";

type HookExecutionMode = "sync" | "async";

type HookHandlerType = "command" | "prompt" | "agent";

type HookOutputEntryKind = "warning" | "stop" | "feedback" | "context" | "error";

type HookOutputEntry = {
    kind: HookOutputEntryKind;
    text: string;
};

type HookRunStatus = "running" | "completed" | "failed" | "blocked" | "stopped";

type HookScope = "thread" | "turn";

type HookSource = "system" | "user" | "project" | "mdm" | "sessionFlags" | "plugin" | "cloudRequirements" | "cloudManagedConfig" | "legacyManagedConfigFile" | "legacyManagedConfigMdm" | "unknown";

type HookRunSummary = {
    id: string;
    eventName: HookEventName;
    handlerType: HookHandlerType;
    executionMode: HookExecutionMode;
    scope: HookScope;
    sourcePath: AbsolutePathBuf;
    source: HookSource;
    displayOrder: bigint;
    status: HookRunStatus;
    statusMessage: string | null;
    startedAt: bigint;
    completedAt: bigint | null;
    durationMs: bigint | null;
    entries: Array<HookOutputEntry>;
};

type HookCompletedNotification = {
    threadId: string;
    turnId: string | null;
    run: HookRunSummary;
};

type HookPromptFragment = {
    text: string;
    hookRunId: string;
};

type HookStartedNotification = {
    threadId: string;
    turnId: string | null;
    run: HookRunSummary;
};

type HooksListParams = {
    /**
     * When empty, defaults to the current session working directory.
     */
    cwds?: Array<string>;
};

/**
 * Classifies an assistant message as interim commentary or final answer text.
 *
 * Providers do not emit this consistently, so callers must treat `None` as
 * "phase unknown" and keep compatibility behavior for legacy models.
 */
type MessagePhase = "commentary" | "final_answer";

type McpToolCallAppContext = {
    connectorId: string;
    linkId: string | null;
    resourceUri: string | null;
};

type McpToolCallError = {
    message: string;
};

type McpToolCallResult = {
    content: Array<JsonValue>;
    structuredContent: JsonValue | null;
    _meta: JsonValue | null;
};

type McpToolCallStatus = "inProgress" | "completed" | "failed";

type MemoryCitationEntry = {
    path: string;
    lineStart: number;
    lineEnd: number;
    note: string;
};

type MemoryCitation = {
    entries: Array<MemoryCitationEntry>;
    threadIds: Array<string>;
};

type PatchApplyStatus = "inProgress" | "completed" | "failed" | "declined";

type SubAgentActivityKind = "started" | "interacted" | "interrupted";

type ImageDetail = "auto" | "low" | "high" | "original";

type TextElement = {
    /**
     * Byte range in the parent `text` buffer that this element occupies.
     */
    byteRange: ByteRange;
    /**
     * Optional human-readable placeholder for the element, displayed in the UI.
     */
    placeholder: string | null;
};

type UserInput = {
    "type": "text";
    text: string;
    /**
     * UI-defined spans within `text` used to render or persist special elements.
     */
    text_elements: Array<TextElement>;
} | {
    "type": "image";
    detail?: ImageDetail;
    url: string;
} | {
    "type": "localImage";
    detail?: ImageDetail;
    path: string;
} | {
    "type": "skill";
    name: string;
    path: string;
} | {
    "type": "mention";
    name: string;
    path: string;
};

type WebSearchAction$2 = {
    "type": "search";
    query: string | null;
    queries: Array<string> | null;
} | {
    "type": "openPage";
    url: string | null;
} | {
    "type": "findInPage";
    url: string | null;
    pattern: string | null;
} | {
    "type": "other";
};

type ThreadItem$1 = {
    "type": "userMessage";
    id: string;
    clientId: string | null;
    content: Array<UserInput>;
} | {
    "type": "hookPrompt";
    id: string;
    fragments: Array<HookPromptFragment>;
} | {
    "type": "agentMessage";
    id: string;
    text: string;
    phase: MessagePhase | null;
    memoryCitation: MemoryCitation | null;
} | {
    "type": "plan";
    id: string;
    text: string;
} | {
    "type": "reasoning";
    id: string;
    summary: Array<string>;
    content: Array<string>;
} | {
    "type": "commandExecution";
    id: string;
    /**
     * The command to be executed.
     */
    command: string;
    /**
     * The command's working directory.
     */
    cwd: LegacyAppPathString;
    /**
     * Identifier for the underlying PTY process (when available).
     */
    processId: string | null;
    source: CommandExecutionSource$1;
    status: CommandExecutionStatus;
    /**
     * A best-effort parsing of the command to understand the action(s) it will perform.
     * This returns a list of CommandAction objects because a single shell command may
     * be composed of many commands piped together.
     */
    commandActions: Array<CommandAction$1>;
    /**
     * The command's output, aggregated from stdout and stderr.
     */
    aggregatedOutput: string | null;
    /**
     * The command's exit code.
     */
    exitCode: number | null;
    /**
     * The duration of the command execution in milliseconds.
     */
    durationMs: number | null;
} | {
    "type": "fileChange";
    id: string;
    changes: Array<FileUpdateChange>;
    status: PatchApplyStatus;
} | {
    "type": "mcpToolCall";
    id: string;
    server: string;
    tool: string;
    status: McpToolCallStatus;
    arguments: JsonValue;
    appContext: McpToolCallAppContext | null;
    /**
     * Deprecated: use `appContext.resourceUri` instead.
     */
    mcpAppResourceUri?: string;
    pluginId: string | null;
    result: McpToolCallResult | null;
    error: McpToolCallError | null;
    /**
     * The duration of the MCP tool call in milliseconds.
     */
    durationMs: number | null;
} | {
    "type": "dynamicToolCall";
    id: string;
    namespace: string | null;
    tool: string;
    arguments: JsonValue;
    status: DynamicToolCallStatus;
    contentItems: Array<DynamicToolCallOutputContentItem$1> | null;
    success: boolean | null;
    /**
     * The duration of the dynamic tool call in milliseconds.
     */
    durationMs: number | null;
} | {
    "type": "collabAgentToolCall";
    /**
     * Unique identifier for this collab tool call.
     */
    id: string;
    /**
     * Name of the collab tool that was invoked.
     */
    tool: CollabAgentTool;
    /**
     * Current status of the collab tool call.
     */
    status: CollabAgentToolCallStatus;
    /**
     * Thread ID of the agent issuing the collab request.
     */
    senderThreadId: string;
    /**
     * Thread ID of the receiving agent, when applicable. In case of spawn operation,
     * this corresponds to the newly spawned agent.
     */
    receiverThreadIds: Array<string>;
    /**
     * Prompt text sent as part of the collab tool call, when available.
     */
    prompt: string | null;
    /**
     * Model requested for the spawned agent, when applicable.
     */
    model: string | null;
    /**
     * Reasoning effort requested for the spawned agent, when applicable.
     */
    reasoningEffort: ReasoningEffort$1 | null;
    /**
     * Last known status of the target agents, when available.
     */
    agentsStates: {
        [key in string]?: CollabAgentState;
    };
} | {
    "type": "subAgentActivity";
    id: string;
    kind: SubAgentActivityKind;
    agentThreadId: string;
    agentPath: string;
} | {
    "type": "webSearch";
    id: string;
    query: string;
    action: WebSearchAction$2 | null;
} | {
    "type": "imageView";
    id: string;
    path: AbsolutePathBuf;
} | {
    "type": "sleep";
    id: string;
    durationMs: number;
} | {
    "type": "imageGeneration";
    id: string;
    status: string;
    revisedPrompt: string | null;
    result: string;
    savedPath?: AbsolutePathBuf;
} | {
    "type": "enteredReviewMode";
    id: string;
    review: string;
} | {
    "type": "exitedReviewMode";
    id: string;
    review: string;
} | {
    "type": "contextCompaction";
    id: string;
};

type ItemCompletedNotification = {
    item: ThreadItem$1;
    threadId: string;
    turnId: string;
    /**
     * Unix timestamp (in milliseconds) when this item lifecycle completed.
     */
    completedAtMs: number;
};

/**
 * [UNSTABLE] Temporary notification payload for approval auto-review. This
 * shape is expected to change soon.
 */
type ItemGuardianApprovalReviewCompletedNotification = {
    threadId: string;
    turnId: string;
    /**
     * Unix timestamp (in milliseconds) when this review started.
     */
    startedAtMs: number;
    /**
     * Unix timestamp (in milliseconds) when this review completed.
     */
    completedAtMs: number;
    /**
     * Stable identifier for this review.
     */
    reviewId: string;
    /**
     * Identifier for the reviewed item or tool call when one exists.
     *
     * In most cases, one review maps to one target item. The exceptions are
     * - execve reviews, where a single command may contain multiple execve
     *   calls to review (only possible when using the shell_zsh_fork feature)
     * - network policy reviews, where there is no target item
     *
     * A network call is triggered by a CommandExecution item, so having a
     * target_item_id set to the CommandExecution item would be misleading
     * because the review is about the network call, not the command execution.
     * Therefore, target_item_id is set to None for network policy reviews.
     */
    targetItemId: string | null;
    decisionSource: AutoReviewDecisionSource;
    review: GuardianApprovalReview;
    action: GuardianApprovalReviewAction;
};

/**
 * [UNSTABLE] Temporary notification payload for approval auto-review. This
 * shape is expected to change soon.
 */
type ItemGuardianApprovalReviewStartedNotification = {
    threadId: string;
    turnId: string;
    /**
     * Unix timestamp (in milliseconds) when this review started.
     */
    startedAtMs: number;
    /**
     * Stable identifier for this review.
     */
    reviewId: string;
    /**
     * Identifier for the reviewed item or tool call when one exists.
     *
     * In most cases, one review maps to one target item. The exceptions are
     * - execve reviews, where a single command may contain multiple execve
     *   calls to review (only possible when using the shell_zsh_fork feature)
     * - network policy reviews, where there is no target item
     *
     * A network call is triggered by a CommandExecution item, so having a
     * target_item_id set to the CommandExecution item would be misleading
     * because the review is about the network call, not the command execution.
     * Therefore, target_item_id is set to None for network policy reviews.
     */
    targetItemId: string | null;
    review: GuardianApprovalReview;
    action: GuardianApprovalReviewAction;
};

type ItemStartedNotification = {
    item: ThreadItem$1;
    threadId: string;
    turnId: string;
    /**
     * Unix timestamp (in milliseconds) when this item lifecycle started.
     */
    startedAtMs: number;
};

type McpServerStatusDetail = "full" | "toolsAndAuthOnly";

type ListMcpServerStatusParams = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to a server-defined value.
     */
    limit?: number | null;
    /**
     * Controls how much MCP inventory data to fetch for each server.
     * Defaults to `Full` when omitted.
     */
    detail?: McpServerStatusDetail | null;
    threadId?: string | null;
};

type LoginAccountParams$1 = {
    "type": "apiKey";
    apiKey: string;
} | {
    "type": "chatgpt";
    codexStreamlinedLogin?: boolean;
} | {
    "type": "chatgptDeviceCode";
} | {
    "type": "chatgptAuthTokens";
    /**
     * Access token (JWT) supplied by the client.
     * This token is used for backend API requests and email extraction.
     */
    accessToken: string;
    /**
     * Workspace/account identifier supplied by the client.
     */
    chatgptAccountId: string;
    /**
     * Optional plan type supplied by the client.
     *
     * When `null`, Codex attempts to derive the plan type from access-token
     * claims. If unavailable, the plan defaults to `unknown`.
     */
    chatgptPlanType?: string | null;
};

type LoginAccountResponse$1 = {
    "type": "apiKey";
} | {
    "type": "chatgpt";
    loginId: string;
    /**
     * URL the client should open in a browser to initiate the OAuth flow.
     */
    authUrl: string;
} | {
    "type": "chatgptDeviceCode";
    loginId: string;
    /**
     * URL the client should open in a browser to complete device code authorization.
     */
    verificationUrl: string;
    /**
     * One-time code the user must enter after signing in.
     */
    userCode: string;
} | {
    "type": "chatgptAuthTokens";
};

type LogoutAccountResponse = Record<string, never>;

type MarketplaceAddParams = {
    source: string;
    refName?: string | null;
    sparsePaths?: Array<string> | null;
};

type MarketplaceRemoveParams = {
    marketplaceName: string;
};

type MarketplaceUpgradeParams = {
    marketplaceName?: string | null;
};

type McpResourceReadParams = {
    threadId?: string | null;
    server: string;
    uri: string;
};

type McpServerOauthLoginCompletedNotification = {
    name: string;
    success: boolean;
    error?: string;
};

type McpServerOauthLoginParams = {
    name: string;
    scopes?: Array<string> | null;
    timeoutSecs?: bigint | null;
};

type McpServerStartupState = "starting" | "ready" | "failed" | "cancelled";

type McpServerStatusUpdatedNotification = {
    threadId: string | null;
    name: string;
    status: McpServerStartupState;
    error: string | null;
};

type McpServerToolCallParams = {
    threadId: string;
    server: string;
    tool: string;
    arguments?: JsonValue;
    _meta?: JsonValue;
};

type McpToolCallProgressNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    message: string;
};

/**
 * Canonical user-input modality tags advertised by a model.
 */
type InputModality = "text" | "image";

type ModelAvailabilityNux = {
    message: string;
};

type ModelServiceTier = {
    id: string;
    name: string;
    description: string;
};

type ModelUpgradeInfo = {
    model: string;
    upgradeCopy: string | null;
    modelLink: string | null;
    migrationMarkdown: string | null;
};

type ReasoningEffortOption = {
    reasoningEffort: ReasoningEffort$1;
    description: string;
};

type Model = {
    id: string;
    model: string;
    upgrade: string | null;
    upgradeInfo: ModelUpgradeInfo | null;
    availabilityNux: ModelAvailabilityNux | null;
    displayName: string;
    description: string;
    hidden: boolean;
    supportedReasoningEfforts: Array<ReasoningEffortOption>;
    defaultReasoningEffort: ReasoningEffort$1;
    inputModalities: Array<InputModality>;
    supportsPersonality: boolean;
    /**
     * Deprecated: use `serviceTiers` instead.
     */
    additionalSpeedTiers: Array<string>;
    serviceTiers: Array<ModelServiceTier>;
    /**
     * Catalog default service tier id for this model, when one is configured.
     */
    defaultServiceTier: string | null;
    isDefault: boolean;
};

type ModelListParams$1 = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to a reasonable server-side value.
     */
    limit?: number | null;
    /**
     * When true, include models that are hidden from the default picker list.
     */
    includeHidden?: boolean | null;
};

type ModelListResponse$1 = {
    data: Array<Model>;
    /**
     * Opaque cursor to pass to the next call to continue after the last item.
     * If None, there are no more items to return.
     */
    nextCursor: string | null;
};

type ModelProviderCapabilitiesReadParams = Record<string, never>;

type ModelRerouteReason = "highRiskCyberActivity";

type ModelReroutedNotification = {
    threadId: string;
    turnId: string;
    fromModel: string;
    toModel: string;
    reason: ModelRerouteReason;
};

type ModelSafetyBufferingUpdatedNotification = {
    threadId: string;
    turnId: string;
    model: string;
    useCases: Array<string>;
    reasons: Array<string>;
    showBufferingUi: boolean;
    fasterModel: string | null;
};

type ModelVerification = "trustedAccessForCyber";

type ModelVerificationNotification = {
    threadId: string;
    turnId: string;
    verifications: Array<ModelVerification>;
};

type PermissionProfileListParams = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to the full result set.
     */
    limit?: number | null;
    /**
     * Optional working directory to resolve project config layers.
     */
    cwd?: string | null;
};

/**
 * EXPERIMENTAL - proposed plan streaming deltas for plan items. Clients should
 * not assume concatenated deltas match the completed plan item content.
 */
type PlanDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
};

type PluginShareDiscoverability = "LISTED" | "UNLISTED" | "PRIVATE";

type PluginSharePrincipalType = "user" | "group" | "workspace";

type PluginInstallParams = {
    marketplacePath?: AbsolutePathBuf | null;
    remoteMarketplaceName?: string | null;
    pluginName: string;
};

type PluginInstalledParams = {
    /**
     * Optional working directories used to discover repo marketplaces.
     */
    cwds?: Array<AbsolutePathBuf> | null;
    /**
     * Additional uninstalled plugin names that should be returned when present locally.
     * This is used by mention surfaces that intentionally expose install entrypoints.
     */
    installSuggestionPluginNames?: Array<string> | null;
};

type PluginListMarketplaceKind = "local" | "vertical" | "workspace-directory" | "shared-with-me" | "created-by-me-remote";

type PluginListParams = {
    /**
     * Optional working directories used to discover repo marketplaces. When omitted,
     * only home-scoped marketplaces and the official curated marketplace are considered.
     */
    cwds?: Array<AbsolutePathBuf> | null;
    /**
     * Optional marketplace kind filter. When omitted, only local marketplaces are queried, plus
     * the default remote catalog when enabled by feature flag.
     */
    marketplaceKinds?: Array<PluginListMarketplaceKind> | null;
};

type PluginReadParams = {
    marketplacePath?: AbsolutePathBuf | null;
    remoteMarketplaceName?: string | null;
    pluginName: string;
};

type PluginShareCheckoutParams = {
    remotePluginId: string;
};

type PluginShareDeleteParams = {
    remotePluginId: string;
};

type PluginShareListParams = Record<string, never>;

type PluginShareTargetRole = "reader" | "editor";

type PluginShareTarget = {
    principalType: PluginSharePrincipalType;
    principalId: string;
    role: PluginShareTargetRole;
};

type PluginShareSaveParams = {
    pluginPath: AbsolutePathBuf;
    remotePluginId?: string | null;
    discoverability?: PluginShareDiscoverability | null;
    shareTargets?: Array<PluginShareTarget> | null;
};

type PluginShareUpdateDiscoverability = "UNLISTED" | "PRIVATE";

type PluginShareUpdateTargetsParams = {
    remotePluginId: string;
    discoverability: PluginShareUpdateDiscoverability;
    shareTargets: Array<PluginShareTarget>;
};

type PluginSkillReadParams = {
    remoteMarketplaceName: string;
    remotePluginId: string;
    skillName: string;
};

type PluginUninstallParams = {
    pluginId: string;
};

/**
 * Final process exit notification for `process/spawn`.
 */
type ProcessExitedNotification = {
    /**
     * Client-supplied, connection-scoped `processHandle` from `process/spawn`.
     */
    processHandle: string;
    /**
     * Process exit code.
     */
    exitCode: number;
    /**
     * Buffered stdout capture.
     *
     * Empty when stdout was streamed via `process/outputDelta`.
     */
    stdout: string;
    /**
     * Whether stdout reached `outputBytesCap`.
     *
     * In streaming mode, stdout is empty and cap state is also reported on the
     * final stdout `process/outputDelta` notification.
     */
    stdoutCapReached: boolean;
    /**
     * Buffered stderr capture.
     *
     * Empty when stderr was streamed via `process/outputDelta`.
     */
    stderr: string;
    /**
     * Whether stderr reached `outputBytesCap`.
     *
     * In streaming mode, stderr is empty and cap state is also reported on the
     * final stderr `process/outputDelta` notification.
     */
    stderrCapReached: boolean;
};

/**
 * Stream label for `process/outputDelta` notifications.
 */
type ProcessOutputStream = "stdout" | "stderr";

/**
 * Base64-encoded output chunk emitted for a streaming `process/spawn` request.
 */
type ProcessOutputDeltaNotification = {
    /**
     * Client-supplied, connection-scoped `processHandle` from `process/spawn`.
     */
    processHandle: string;
    /**
     * Output stream this chunk belongs to.
     */
    stream: ProcessOutputStream;
    /**
     * Base64-encoded output bytes.
     */
    deltaBase64: string;
    /**
     * True on the final streamed chunk for this stream when output was
     * truncated by `outputBytesCap`.
     */
    capReached: boolean;
};

type AgentMessageInputContent = {
    "type": "input_text";
    text: string;
} | {
    "type": "encrypted_content";
    encrypted_content: string;
};

type ContentItem = {
    "type": "input_text";
    text: string;
} | {
    "type": "input_image";
    image_url: string;
    detail?: ImageDetail;
} | {
    "type": "output_text";
    text: string;
};

/**
 * Responses API compatible content items that can be returned by a tool call.
 * This is a subset of ContentItem with the types we support as function call outputs.
 */
type FunctionCallOutputContentItem = {
    "type": "input_text";
    text: string;
} | {
    "type": "input_image";
    image_url: string;
    detail?: ImageDetail;
} | {
    "type": "encrypted_content";
    encrypted_content: string;
};

type FunctionCallOutputBody = string | Array<FunctionCallOutputContentItem>;

/**
 * Internal Responses API passthrough metadata copied into underlying chat messages.
 *
 * Responses API strongly types this payload. Do not modify it without first getting API
 * approval and making the corresponding Responses API change.
 */
type InternalChatMessageMetadataPassthrough = {
    turn_id?: string;
};

type LocalShellExecAction = {
    command: Array<string>;
    timeout_ms: bigint | null;
    working_directory: string | null;
    env: {
        [key in string]?: string;
    } | null;
    user: string | null;
};

type LocalShellAction = {
    "type": "exec";
} & LocalShellExecAction;

type LocalShellStatus = "completed" | "in_progress" | "incomplete";

type ReasoningItemContent = {
    "type": "reasoning_text";
    text: string;
} | {
    "type": "text";
    text: string;
};

type ReasoningItemReasoningSummary = {
    "type": "summary_text";
    text: string;
};

type WebSearchAction$1 = {
    "type": "search";
    query?: string;
    queries?: Array<string>;
} | {
    "type": "open_page";
    url?: string;
} | {
    "type": "find_in_page";
    url?: string;
    pattern?: string;
} | {
    "type": "other";
};

type ResponseItem = {
    "type": "message";
    id?: string;
    role: string;
    content: Array<ContentItem>;
    phase?: MessagePhase;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "agent_message";
    id?: string;
    author: string;
    recipient: string;
    content: Array<AgentMessageInputContent>;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "reasoning";
    id?: string;
    summary: Array<ReasoningItemReasoningSummary>;
    content?: Array<ReasoningItemContent>;
    encrypted_content: string | null;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "local_shell_call";
    /**
     * Legacy id field retained for compatibility with older payloads.
     */
    id?: string;
    /**
     * Set when using the Responses API.
     */
    call_id: string | null;
    status: LocalShellStatus;
    action: LocalShellAction;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "function_call";
    id?: string;
    name: string;
    namespace?: string;
    arguments: string;
    call_id: string;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "tool_search_call";
    id?: string;
    call_id: string | null;
    status?: string;
    execution: string;
    arguments: unknown;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "function_call_output";
    id?: string;
    call_id: string;
    output: FunctionCallOutputBody;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "custom_tool_call";
    id?: string;
    status?: string;
    call_id: string;
    name: string;
    input: string;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "custom_tool_call_output";
    id?: string;
    call_id: string;
    name?: string;
    output: FunctionCallOutputBody;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "tool_search_output";
    id?: string;
    call_id: string | null;
    status: string;
    execution: string;
    tools: unknown[];
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "web_search_call";
    id?: string;
    status?: string;
    action?: WebSearchAction$1;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "image_generation_call";
    id?: string;
    status: string;
    revised_prompt?: string;
    result: string;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "compaction";
    id?: string;
    encrypted_content: string;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "compaction_trigger";
} | {
    "type": "context_compaction";
    id?: string;
    encrypted_content?: string;
    internal_chat_message_metadata_passthrough?: InternalChatMessageMetadataPassthrough;
} | {
    "type": "other";
};

type RawResponseItemCompletedNotification = {
    threadId: string;
    turnId: string;
    item: ResponseItem;
};

type ReasoningSummaryPartAddedNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    summaryIndex: number;
};

type ReasoningSummaryTextDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
    summaryIndex: number;
};

type ReasoningTextDeltaNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
    contentIndex: number;
};

type RemoteControlConnectionStatus = "disabled" | "connecting" | "connected" | "errored";

/**
 * Current remote-control connection status and remote identity exposed to clients.
 */
type RemoteControlStatusChangedNotification = {
    status: RemoteControlConnectionStatus;
    serverName: string;
    installationId: string;
    environmentId: string | null;
};

type ReviewDelivery = "inline" | "detached";

type ReviewTarget = {
    "type": "uncommittedChanges";
} | {
    "type": "baseBranch";
    branch: string;
} | {
    "type": "commit";
    sha: string;
    /**
     * Optional human-readable label (e.g., commit subject) for UIs.
     */
    title: string | null;
} | {
    "type": "custom";
    instructions: string;
};

type ReviewStartParams = {
    threadId: string;
    target: ReviewTarget;
    /**
     * Where to run the review: inline (default) on the current thread or
     * detached on a new thread (returned in `reviewThreadId`).
     */
    delivery?: ReviewDelivery | null;
};

type TurnItemsView = "notLoaded" | "summary" | "full";

type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

type Turn = {
    id: string;
    /**
     * Thread items currently included in this turn payload.
     */
    items: Array<ThreadItem$1>;
    /**
     * Describes how much of `items` has been loaded for this turn.
     */
    itemsView: TurnItemsView;
    status: TurnStatus;
    /**
     * Only populated when the Turn's status is failed.
     */
    error: TurnError | null;
    /**
     * Unix timestamp (in seconds) when the turn started.
     */
    startedAt: number | null;
    /**
     * Unix timestamp (in seconds) when the turn completed.
     */
    completedAt: number | null;
    /**
     * Duration between turn start and completion in milliseconds, if known.
     */
    durationMs: number | null;
};

type SendAddCreditsNudgeEmailParams = {
    creditType: AddCreditsNudgeCreditType;
};

type RequestId = string | number;

type ServerRequestResolvedNotification = {
    threadId: string;
    requestId: RequestId;
};

type AgentPath = string;

type ThreadId = string;

type SubAgentSource = "review" | "compact" | {
    "thread_spawn": {
        parent_thread_id: ThreadId;
        depth: number;
        agent_path: AgentPath | null;
        agent_nickname: string | null;
        agent_role: string | null;
    };
} | "memory_consolidation" | {
    "other": string;
};

type SessionSource = "cli" | "vscode" | "exec" | "appServer" | {
    "custom": string;
} | {
    "subAgent": SubAgentSource;
} | "unknown";

/**
 * Notification emitted when watched local skill files change.
 *
 * Treat this as an invalidation signal and re-run `skills/list` with the
 * client's current parameters when refreshed skill metadata is needed.
 */
type SkillsChangedNotification = Record<string, never>;

type SkillsConfigWriteParams = {
    /**
     * Path-based selector.
     */
    path?: AbsolutePathBuf | null;
    /**
     * Name-based selector.
     */
    name?: string | null;
    enabled: boolean;
};

type SkillsExtraRootsSetParams = {
    extraRoots: Array<AbsolutePathBuf>;
};

type SkillsListParams = {
    /**
     * When empty, defaults to the current session working directory.
     */
    cwds?: Array<string>;
    /**
     * When true, bypass the skills cache and re-scan skills from disk.
     */
    forceReload?: boolean;
};

type SortDirection = "asc" | "desc";

type TerminalInteractionNotification = {
    threadId: string;
    turnId: string;
    itemId: string;
    processId: string;
    stdin: string;
};

type ThreadSource = string;

type ThreadActiveFlag = "waitingOnApproval" | "waitingOnUserInput";

type ThreadStatus = {
    "type": "notLoaded";
} | {
    "type": "idle";
} | {
    "type": "systemError";
} | {
    "type": "active";
    activeFlags: Array<ThreadActiveFlag>;
};

type Thread$1 = {
    id: string;
    /**
     * Session id shared by threads that belong to the same session tree.
     */
    sessionId: string;
    /**
     * Source thread id when this thread was created by forking another thread.
     */
    forkedFromId: string | null;
    /**
     * The ID of the parent thread. This will only be set if this thread is a subagent.
     */
    parentThreadId: string | null;
    /**
     * Usually the first user message in the thread, if available.
     */
    preview: string;
    /**
     * Whether the thread is ephemeral and should not be materialized on disk.
     */
    ephemeral: boolean;
    /**
     * Model provider used for this thread (for example, 'openai').
     */
    modelProvider: string;
    /**
     * Unix timestamp (in seconds) when the thread was created.
     */
    createdAt: number;
    /**
     * Unix timestamp (in seconds) when the thread was last updated.
     */
    updatedAt: number;
    /**
     * Unix timestamp (in seconds) used for thread recency ordering.
     */
    recencyAt: number | null;
    /**
     * Current runtime status for the thread.
     */
    status: ThreadStatus;
    /**
     * [UNSTABLE] Path to the thread on disk.
     */
    path: string | null;
    /**
     * Working directory captured for the thread.
     */
    cwd: AbsolutePathBuf;
    /**
     * Version of the CLI that created the thread.
     */
    cliVersion: string;
    /**
     * Origin of the thread (CLI, VSCode, codex exec, codex app-server, etc.).
     */
    source: SessionSource;
    /**
     * Optional analytics source classification for this thread.
     */
    threadSource: ThreadSource | null;
    /**
     * Optional random unique nickname assigned to an AgentControl-spawned sub-agent.
     */
    agentNickname: string | null;
    /**
     * Optional role (agent_role) assigned to an AgentControl-spawned sub-agent.
     */
    agentRole: string | null;
    /**
     * Optional Git metadata captured when the thread was created.
     */
    gitInfo: GitInfo | null;
    /**
     * Optional user-facing thread title.
     */
    name: string | null;
    /**
     * Only populated on `thread/resume`, `thread/rollback`, `thread/fork`, and `thread/read`
     * (when `includeTurns` is true) responses.
     * For all other responses and notifications returning a Thread,
     * the turns field will be an empty list.
     */
    turns: Array<Turn>;
};

type ThreadApproveGuardianDeniedActionParams = {
    threadId: string;
    /**
     * Serialized `codex_protocol::protocol::GuardianAssessmentEvent`.
     */
    event: JsonValue;
};

type ThreadArchiveParams = {
    threadId: string;
};

type ThreadArchivedNotification = {
    threadId: string;
};

type ThreadClosedNotification = {
    threadId: string;
};

type ThreadCompactStartParams = {
    threadId: string;
};

type ThreadCompactStartResponse = Record<string, never>;

type ThreadDeleteParams = {
    threadId: string;
};

type ThreadDeletedNotification = {
    threadId: string;
};

/**
 * There are two ways to fork a thread:
 * 1. By thread_id: load the thread from disk by thread_id and fork it into a new thread.
 * 2. By path: load the thread from disk by path and fork it into a new thread.
 *
 * If using a non-empty path, the thread_id param will be ignored.
 * Empty string path values are treated as absent.
 *
 * Prefer using thread_id whenever possible.
 */
type ThreadForkParams = {
    threadId: string; /**
     * Configuration overrides for the forked thread, if any.
     */
    model?: string | null;
    modelProvider?: string | null;
    serviceTier?: string | null | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval$1 | null; /**
     * Override where approval requests are routed for review on this thread
     * and subsequent turns.
     */
    approvalsReviewer?: ApprovalsReviewer | null;
    sandbox?: SandboxMode$1 | null;
    config?: {
        [key in string]?: JsonValue;
    } | null;
    baseInstructions?: string | null;
    developerInstructions?: string | null;
    ephemeral?: boolean; /**
     * Optional client-supplied analytics source classification for this forked thread.
     */
    threadSource?: ThreadSource | null;
};

type ThreadForkResponse = {
    thread: Thread$1;
    model: string;
    modelProvider: string;
    serviceTier: string | null;
    cwd: AbsolutePathBuf; /**
     * Environment-native paths to instruction source files currently loaded for this thread.
     */
    instructionSources: Array<LegacyAppPathString>;
    approvalPolicy: AskForApproval$1; /**
     * Reviewer currently used for approval requests on this thread.
     */
    approvalsReviewer: ApprovalsReviewer; /**
     * Legacy sandbox policy retained for compatibility. Experimental clients
     * should prefer `activePermissionProfile` for profile provenance.
     */
    sandbox: SandboxPolicy;
    reasoningEffort: ReasoningEffort$1 | null;
};

type ThreadGoalStatus = "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";

type ThreadGoal = {
    threadId: string;
    objective: string;
    status: ThreadGoalStatus;
    tokenBudget: number | null;
    tokensUsed: number;
    timeUsedSeconds: number;
    createdAt: number;
    updatedAt: number;
};

type ThreadGoalClearParams = {
    threadId: string;
};

type ThreadGoalClearedNotification = {
    threadId: string;
};

type ThreadGoalGetParams = {
    threadId: string;
};

type ThreadGoalSetParams = {
    threadId: string;
    objective?: string | null;
    status?: ThreadGoalStatus | null;
    tokenBudget?: number | null;
};

type ThreadGoalUpdatedNotification = {
    threadId: string;
    turnId: string | null;
    goal: ThreadGoal;
};

type ThreadInjectItemsParams = {
    threadId: string;
    /**
     * Raw Responses API items to append to the thread's model-visible history.
     */
    items: Array<JsonValue>;
};

type ThreadSortKey = "created_at" | "updated_at" | "recency_at";

type ThreadSourceKind = "cli" | "vscode" | "exec" | "appServer" | "subAgent" | "subAgentReview" | "subAgentCompact" | "subAgentThreadSpawn" | "subAgentOther" | "unknown";

type ThreadListParams = {
    cursor?: string | null; /**
     * Optional page size; defaults to a reasonable server-side value.
     */
    limit?: number | null; /**
     * Optional sort key; defaults to created_at.
     */
    sortKey?: ThreadSortKey | null; /**
     * Optional sort direction; defaults to descending (newest first).
     */
    sortDirection?: SortDirection | null; /**
     * Optional provider filter; when set, only sessions recorded under these
     * providers are returned. When present but empty, includes all providers.
     */
    modelProviders?: Array<string> | null; /**
     * Optional source filter; when set, only sessions from these source kinds
     * are returned. When omitted or empty, defaults to interactive sources.
     */
    sourceKinds?: Array<ThreadSourceKind> | null; /**
     * Optional archived filter; when set to true, only archived threads are returned.
     * If false or null, only non-archived threads are returned.
     */
    archived?: boolean | null; /**
     * Optional cwd filter or filters; when set, only threads whose session cwd
     * exactly matches one of these paths are returned.
     */
    cwd?: string | Array<string> | null; /**
     * If true, return from the state DB without scanning JSONL rollouts to
     * repair thread metadata. Omitted or false preserves scan-and-repair
     * behavior.
     */
    useStateDbOnly?: boolean; /**
     * Optional substring filter for the extracted thread title.
     */
    searchTerm?: string | null;
};

type ThreadLoadedListParams = {
    /**
     * Opaque pagination cursor returned by a previous call.
     */
    cursor?: string | null;
    /**
     * Optional page size; defaults to no limit.
     */
    limit?: number | null;
};

type ThreadMetadataGitInfoUpdateParams = {
    /**
     * Omit to leave the stored commit unchanged, set to `null` to clear it,
     * or provide a non-empty string to replace it.
     */
    sha?: string | null;
    /**
     * Omit to leave the stored branch unchanged, set to `null` to clear it,
     * or provide a non-empty string to replace it.
     */
    branch?: string | null;
    /**
     * Omit to leave the stored origin URL unchanged, set to `null` to clear it,
     * or provide a non-empty string to replace it.
     */
    originUrl?: string | null;
};

type ThreadMetadataUpdateParams = {
    threadId: string;
    /**
     * Patch the stored Git metadata for this thread.
     * Omit a field to leave it unchanged, set it to `null` to clear it, or
     * provide a string to replace the stored value.
     */
    gitInfo?: ThreadMetadataGitInfoUpdateParams | null;
};

type ThreadNameUpdatedNotification = {
    threadId: string;
    threadName?: string;
};

type ThreadReadParams = {
    threadId: string;
    /**
     * When true, include turns and their items from rollout history.
     */
    includeTurns?: boolean;
};

/**
 * EXPERIMENTAL - thread realtime audio chunk.
 */
type ThreadRealtimeAudioChunk = {
    data: string;
    sampleRate: number;
    numChannels: number;
    samplesPerChannel: number | null;
    itemId: string | null;
};

/**
 * EXPERIMENTAL - emitted when thread realtime transport closes.
 */
type ThreadRealtimeClosedNotification = {
    threadId: string;
    reason: string | null;
};

/**
 * EXPERIMENTAL - emitted when thread realtime encounters an error.
 */
type ThreadRealtimeErrorNotification = {
    threadId: string;
    message: string;
};

/**
 * EXPERIMENTAL - raw non-audio thread realtime item emitted by the backend.
 */
type ThreadRealtimeItemAddedNotification = {
    threadId: string;
    item: JsonValue;
};

/**
 * EXPERIMENTAL - streamed output audio emitted by thread realtime.
 */
type ThreadRealtimeOutputAudioDeltaNotification = {
    threadId: string;
    audio: ThreadRealtimeAudioChunk;
};

/**
 * EXPERIMENTAL - emitted with the remote SDP for a WebRTC realtime session.
 */
type ThreadRealtimeSdpNotification = {
    threadId: string;
    sdp: string;
};

type RealtimeConversationVersion = "v1" | "v2";

/**
 * EXPERIMENTAL - emitted when thread realtime startup is accepted.
 */
type ThreadRealtimeStartedNotification = {
    threadId: string;
    realtimeSessionId: string | null;
    version: RealtimeConversationVersion;
};

/**
 * EXPERIMENTAL - flat transcript delta emitted whenever realtime
 * transcript text changes.
 */
type ThreadRealtimeTranscriptDeltaNotification = {
    threadId: string;
    role: string;
    /**
     * Live transcript delta from the realtime event.
     */
    delta: string;
};

/**
 * EXPERIMENTAL - final transcript text emitted when realtime completes
 * a transcript part.
 */
type ThreadRealtimeTranscriptDoneNotification = {
    threadId: string;
    role: string;
    /**
     * Final complete text for the transcript part.
     */
    text: string;
};

type Personality = "none" | "friendly" | "pragmatic";

/**
 * There are three ways to resume a thread:
 * 1. By thread_id: load the thread from disk by thread_id and resume it.
 * 2. By history: instantiate the thread from memory and resume it.
 * 3. By path: load the thread from disk by path and resume it.
 *
 * For non-running threads, the precedence is: history > non-empty path > thread_id.
 * If using history or a non-empty path for a non-running thread, the thread_id
 * param will be ignored.
 *
 * If thread_id identifies a running thread, app-server rejoins that thread and
 * treats a non-empty path as a consistency check against the active rollout path.
 * Empty string path values are treated as absent.
 *
 * Prefer using thread_id whenever possible.
 */
type ThreadResumeParams = {
    threadId: string; /**
     * Configuration overrides for the resumed thread, if any.
     */
    model?: string | null;
    modelProvider?: string | null;
    serviceTier?: string | null | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval$1 | null; /**
     * Override where approval requests are routed for review on this thread
     * and subsequent turns.
     */
    approvalsReviewer?: ApprovalsReviewer | null;
    sandbox?: SandboxMode$1 | null;
    config?: {
        [key in string]?: JsonValue;
    } | null;
    baseInstructions?: string | null;
    developerInstructions?: string | null;
    personality?: Personality | null;
};

type ThreadResumeResponse$1 = {
    thread: Thread$1;
    model: string;
    modelProvider: string;
    serviceTier: string | null;
    cwd: AbsolutePathBuf; /**
     * Environment-native paths to instruction source files currently loaded for this thread.
     */
    instructionSources: Array<LegacyAppPathString>;
    approvalPolicy: AskForApproval$1; /**
     * Reviewer currently used for approval requests on this thread.
     */
    approvalsReviewer: ApprovalsReviewer; /**
     * Legacy sandbox policy retained for compatibility. Experimental clients
     * should prefer `activePermissionProfile` for profile provenance.
     */
    sandbox: SandboxPolicy;
    reasoningEffort: ReasoningEffort$1 | null;
};

type ThreadRollbackParams = {
    threadId: string;
    /**
     * The number of turns to drop from the end of the thread. Must be >= 1.
     *
     * This only modifies the thread's history and does not revert local file changes
     * that have been made by the agent. Clients are responsible for reverting these changes.
     */
    numTurns: number;
};

type ThreadRollbackResponse = {
    /**
     * The updated thread after applying the rollback, with `turns` populated.
     *
     * The ThreadItems stored in each Turn are lossy since we explicitly do not
     * persist all agent interactions, such as command executions. This is the same
     * behavior as `thread/resume`.
     */
    thread: Thread$1;
};

type ThreadSetNameParams = {
    threadId: string;
    name: string;
};

/**
 * Settings for a collaboration mode.
 */
type Settings = {
    model: string;
    reasoning_effort: ReasoningEffort$1 | null;
    developer_instructions: string | null;
};

/**
 * Collaboration mode for a Codex session.
 */
type CollaborationMode = {
    mode: ModeKind;
    settings: Settings;
};

type ThreadSettings = {
    cwd: AbsolutePathBuf;
    approvalPolicy: AskForApproval$1;
    approvalsReviewer: ApprovalsReviewer;
    sandboxPolicy: SandboxPolicy;
    activePermissionProfile: ActivePermissionProfile | null;
    model: string;
    modelProvider: string;
    serviceTier: string | null;
    effort: ReasoningEffort$1 | null;
    summary: ReasoningSummary | null;
    collaborationMode: CollaborationMode;
    personality: Personality | null;
};

type ThreadSettingsUpdatedNotification = {
    threadId: string;
    threadSettings: ThreadSettings;
};

type ThreadShellCommandParams = {
    threadId: string;
    /**
     * Shell command string evaluated by the thread's configured shell.
     * Unlike `command/exec`, this intentionally preserves shell syntax
     * such as pipes, redirects, and quoting. This runs unsandboxed with full
     * access rather than inheriting the thread sandbox policy.
     */
    command: string;
};

type ThreadStartSource = "startup" | "clear";

type ThreadStartParams$1 = {
    model?: string | null;
    modelProvider?: string | null;
    serviceTier?: string | null | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval$1 | null; /**
     * Override where approval requests are routed for review on this thread
     * and subsequent turns.
     */
    approvalsReviewer?: ApprovalsReviewer | null;
    sandbox?: SandboxMode$1 | null;
    config?: {
        [key in string]?: JsonValue;
    } | null;
    serviceName?: string | null;
    baseInstructions?: string | null;
    developerInstructions?: string | null;
    personality?: Personality | null;
    ephemeral?: boolean | null;
    sessionStartSource?: ThreadStartSource | null; /**
     * Optional client-supplied analytics source classification for this thread.
     */
    threadSource?: ThreadSource | null;
};

type ThreadStartResponse$1 = {
    thread: Thread$1;
    model: string;
    modelProvider: string;
    serviceTier: string | null;
    cwd: AbsolutePathBuf; /**
     * Environment-native paths to instruction source files currently loaded for this thread.
     */
    instructionSources: Array<LegacyAppPathString>;
    approvalPolicy: AskForApproval$1; /**
     * Reviewer currently used for approval requests on this thread.
     */
    approvalsReviewer: ApprovalsReviewer; /**
     * Legacy sandbox policy retained for compatibility. Experimental clients
     * should prefer `activePermissionProfile` for profile provenance.
     */
    sandbox: SandboxPolicy;
    reasoningEffort: ReasoningEffort$1 | null;
};

type ThreadStartedNotification = {
    thread: Thread$1;
};

type ThreadStatusChangedNotification = {
    threadId: string;
    status: ThreadStatus;
};

type TokenUsageBreakdown = {
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
};

type ThreadTokenUsage = {
    total: TokenUsageBreakdown;
    last: TokenUsageBreakdown;
    modelContextWindow: number | null;
};

type ThreadTokenUsageUpdatedNotification = {
    threadId: string;
    turnId: string;
    tokenUsage: ThreadTokenUsage;
};

type ThreadUnarchiveParams = {
    threadId: string;
};

type ThreadUnarchivedNotification = {
    threadId: string;
};

type ThreadUnsubscribeParams = {
    threadId: string;
};

type TurnCompletedNotification = {
    threadId: string;
    turn: Turn;
};

/**
 * Notification that the turn-level unified diff has changed.
 * Contains the latest aggregated diff across all file changes in the turn.
 */
type TurnDiffUpdatedNotification = {
    threadId: string;
    turnId: string;
    diff: string;
};

type TurnInterruptParams$1 = {
    threadId: string;
    turnId: string;
};

type TurnInterruptResponse = Record<string, never>;

type TurnModerationMetadataNotification = {
    threadId: string;
    turnId: string;
    metadata: JsonValue;
};

type TurnPlanStepStatus = "pending" | "inProgress" | "completed";

type TurnPlanStep = {
    step: string;
    status: TurnPlanStepStatus;
};

type TurnPlanUpdatedNotification = {
    threadId: string;
    turnId: string;
    explanation: string | null;
    plan: Array<TurnPlanStep>;
};

type TurnStartParams$1 = {
    threadId: string;
    clientUserMessageId?: string | null;
    input: Array<UserInput>; /**
     * Override the working directory for this turn and subsequent turns.
     */
    cwd?: string | null; /**
     * Override the approval policy for this turn and subsequent turns.
     */
    approvalPolicy?: AskForApproval$1 | null; /**
     * Override where approval requests are routed for review on this turn and
     * subsequent turns.
     */
    approvalsReviewer?: ApprovalsReviewer | null; /**
     * Override the sandbox policy for this turn and subsequent turns.
     */
    sandboxPolicy?: SandboxPolicy | null; /**
     * Override the model for this turn and subsequent turns.
     */
    model?: string | null; /**
     * Override the service tier for this turn and subsequent turns.
     */
    serviceTier?: string | null | null; /**
     * Override the reasoning effort for this turn and subsequent turns.
     */
    effort?: ReasoningEffort$1 | null; /**
     * Override the reasoning summary for this turn and subsequent turns.
     */
    summary?: ReasoningSummary | null; /**
     * Override the personality for this turn and subsequent turns.
     */
    personality?: Personality | null; /**
     * Optional JSON Schema used to constrain the final assistant message for
     * this turn.
     */
    outputSchema?: JsonValue | null;
};

type TurnStartResponse = {
    turn: Turn;
};

type TurnStartedNotification = {
    threadId: string;
    turn: Turn;
};

type TurnSteerParams = {
    threadId: string;
    clientUserMessageId?: string | null;
    input: Array<UserInput>; /**
     * Required active turn id precondition. The request fails when it does not
     * match the currently active turn.
     */
    expectedTurnId: string;
};

type TurnSteerResponse = {
    turnId: string;
};

type WarningNotification = {
    /**
     * Optional thread target when the warning applies to a specific thread.
     */
    threadId: string | null;
    /**
     * Concise warning message for the user.
     */
    message: string;
};

type WindowsSandboxSetupCompletedNotification = {
    mode: WindowsSandboxSetupMode;
    success: boolean;
    error: string | null;
};

type WindowsSandboxSetupStartParams = {
    mode: WindowsSandboxSetupMode;
    cwd?: AbsolutePathBuf | null;
};

type WindowsWorldWritableWarningNotification = {
    samplePaths: Array<string>;
    extraCount: number;
    failedScan: boolean;
};

type ClientInfo$1 = {
    name: string;
    title: string | null;
    version: string;
};

type FuzzyFileSearchParams = {
    query: string;
    roots: Array<string>;
    cancellationToken: string | null;
};

type GetAuthStatusParams = {
    includeToken: boolean | null;
    refreshToken: boolean | null;
};

type GetConversationSummaryParams = {
    rolloutPath: string;
} | {
    conversationId: ThreadId;
};

type GitDiffToRemoteParams = {
    cwd: string;
};

/**
 * Client-declared capabilities negotiated during initialize.
 */
type InitializeCapabilities = {
    /**
     * Opt into receiving experimental API methods and fields.
     */
    experimentalApi: boolean;
    /**
     * Opt into `attestation/generate` requests for upstream `x-oai-attestation`.
     */
    requestAttestation: boolean;
    /**
     * Allow downstream MCP servers to request OpenAI extended form elicitations.
     */
    mcpServerOpenaiFormElicitation?: boolean;
    /**
     * Exact notification method names that should be suppressed for this
     * connection (for example `thread/started`).
     */
    optOutNotificationMethods?: Array<string> | null;
};

type InitializeParams$1 = {
    clientInfo: ClientInfo$1;
    capabilities: InitializeCapabilities | null;
};

/**
 * Request from the client to the server.
 */
type ClientRequest = {
    "method": "initialize";
    id: RequestId;
    params: InitializeParams$1;
} | {
    "method": "thread/start";
    id: RequestId;
    params: ThreadStartParams$1;
} | {
    "method": "thread/resume";
    id: RequestId;
    params: ThreadResumeParams;
} | {
    "method": "thread/fork";
    id: RequestId;
    params: ThreadForkParams;
} | {
    "method": "thread/archive";
    id: RequestId;
    params: ThreadArchiveParams;
} | {
    "method": "thread/delete";
    id: RequestId;
    params: ThreadDeleteParams;
} | {
    "method": "thread/unsubscribe";
    id: RequestId;
    params: ThreadUnsubscribeParams;
} | {
    "method": "thread/name/set";
    id: RequestId;
    params: ThreadSetNameParams;
} | {
    "method": "thread/goal/set";
    id: RequestId;
    params: ThreadGoalSetParams;
} | {
    "method": "thread/goal/get";
    id: RequestId;
    params: ThreadGoalGetParams;
} | {
    "method": "thread/goal/clear";
    id: RequestId;
    params: ThreadGoalClearParams;
} | {
    "method": "thread/metadata/update";
    id: RequestId;
    params: ThreadMetadataUpdateParams;
} | {
    "method": "thread/unarchive";
    id: RequestId;
    params: ThreadUnarchiveParams;
} | {
    "method": "thread/compact/start";
    id: RequestId;
    params: ThreadCompactStartParams;
} | {
    "method": "thread/shellCommand";
    id: RequestId;
    params: ThreadShellCommandParams;
} | {
    "method": "thread/approveGuardianDeniedAction";
    id: RequestId;
    params: ThreadApproveGuardianDeniedActionParams;
} | {
    "method": "thread/rollback";
    id: RequestId;
    params: ThreadRollbackParams;
} | {
    "method": "thread/list";
    id: RequestId;
    params: ThreadListParams;
} | {
    "method": "thread/loaded/list";
    id: RequestId;
    params: ThreadLoadedListParams;
} | {
    "method": "thread/read";
    id: RequestId;
    params: ThreadReadParams;
} | {
    "method": "thread/inject_items";
    id: RequestId;
    params: ThreadInjectItemsParams;
} | {
    "method": "skills/list";
    id: RequestId;
    params: SkillsListParams;
} | {
    "method": "skills/extraRoots/set";
    id: RequestId;
    params: SkillsExtraRootsSetParams;
} | {
    "method": "hooks/list";
    id: RequestId;
    params: HooksListParams;
} | {
    "method": "marketplace/add";
    id: RequestId;
    params: MarketplaceAddParams;
} | {
    "method": "marketplace/remove";
    id: RequestId;
    params: MarketplaceRemoveParams;
} | {
    "method": "marketplace/upgrade";
    id: RequestId;
    params: MarketplaceUpgradeParams;
} | {
    "method": "plugin/list";
    id: RequestId;
    params: PluginListParams;
} | {
    "method": "plugin/installed";
    id: RequestId;
    params: PluginInstalledParams;
} | {
    "method": "plugin/read";
    id: RequestId;
    params: PluginReadParams;
} | {
    "method": "plugin/skill/read";
    id: RequestId;
    params: PluginSkillReadParams;
} | {
    "method": "plugin/share/save";
    id: RequestId;
    params: PluginShareSaveParams;
} | {
    "method": "plugin/share/updateTargets";
    id: RequestId;
    params: PluginShareUpdateTargetsParams;
} | {
    "method": "plugin/share/list";
    id: RequestId;
    params: PluginShareListParams;
} | {
    "method": "plugin/share/checkout";
    id: RequestId;
    params: PluginShareCheckoutParams;
} | {
    "method": "plugin/share/delete";
    id: RequestId;
    params: PluginShareDeleteParams;
} | {
    "method": "app/list";
    id: RequestId;
    params: AppsListParams;
} | {
    "method": "fs/readFile";
    id: RequestId;
    params: FsReadFileParams;
} | {
    "method": "fs/writeFile";
    id: RequestId;
    params: FsWriteFileParams;
} | {
    "method": "fs/createDirectory";
    id: RequestId;
    params: FsCreateDirectoryParams;
} | {
    "method": "fs/getMetadata";
    id: RequestId;
    params: FsGetMetadataParams;
} | {
    "method": "fs/readDirectory";
    id: RequestId;
    params: FsReadDirectoryParams;
} | {
    "method": "fs/remove";
    id: RequestId;
    params: FsRemoveParams;
} | {
    "method": "fs/copy";
    id: RequestId;
    params: FsCopyParams;
} | {
    "method": "fs/watch";
    id: RequestId;
    params: FsWatchParams;
} | {
    "method": "fs/unwatch";
    id: RequestId;
    params: FsUnwatchParams;
} | {
    "method": "skills/config/write";
    id: RequestId;
    params: SkillsConfigWriteParams;
} | {
    "method": "plugin/install";
    id: RequestId;
    params: PluginInstallParams;
} | {
    "method": "plugin/uninstall";
    id: RequestId;
    params: PluginUninstallParams;
} | {
    "method": "turn/start";
    id: RequestId;
    params: TurnStartParams$1;
} | {
    "method": "turn/steer";
    id: RequestId;
    params: TurnSteerParams;
} | {
    "method": "turn/interrupt";
    id: RequestId;
    params: TurnInterruptParams$1;
} | {
    "method": "review/start";
    id: RequestId;
    params: ReviewStartParams;
} | {
    "method": "model/list";
    id: RequestId;
    params: ModelListParams$1;
} | {
    "method": "modelProvider/capabilities/read";
    id: RequestId;
    params: ModelProviderCapabilitiesReadParams;
} | {
    "method": "experimentalFeature/list";
    id: RequestId;
    params: ExperimentalFeatureListParams;
} | {
    "method": "permissionProfile/list";
    id: RequestId;
    params: PermissionProfileListParams;
} | {
    "method": "experimentalFeature/enablement/set";
    id: RequestId;
    params: ExperimentalFeatureEnablementSetParams;
} | {
    "method": "mcpServer/oauth/login";
    id: RequestId;
    params: McpServerOauthLoginParams;
} | {
    "method": "config/mcpServer/reload";
    id: RequestId;
    params: undefined;
} | {
    "method": "mcpServerStatus/list";
    id: RequestId;
    params: ListMcpServerStatusParams;
} | {
    "method": "mcpServer/resource/read";
    id: RequestId;
    params: McpResourceReadParams;
} | {
    "method": "mcpServer/tool/call";
    id: RequestId;
    params: McpServerToolCallParams;
} | {
    "method": "windowsSandbox/setupStart";
    id: RequestId;
    params: WindowsSandboxSetupStartParams;
} | {
    "method": "windowsSandbox/readiness";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/login/start";
    id: RequestId;
    params: LoginAccountParams$1;
} | {
    "method": "account/login/cancel";
    id: RequestId;
    params: CancelLoginAccountParams$1;
} | {
    "method": "account/logout";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/rateLimits/read";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/rateLimitResetCredit/consume";
    id: RequestId;
    params: ConsumeAccountRateLimitResetCreditParams;
} | {
    "method": "account/usage/read";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/workspaceMessages/read";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/sendAddCreditsNudgeEmail";
    id: RequestId;
    params: SendAddCreditsNudgeEmailParams;
} | {
    "method": "feedback/upload";
    id: RequestId;
    params: FeedbackUploadParams;
} | {
    "method": "command/exec";
    id: RequestId;
    params: CommandExecParams;
} | {
    "method": "command/exec/write";
    id: RequestId;
    params: CommandExecWriteParams;
} | {
    "method": "command/exec/terminate";
    id: RequestId;
    params: CommandExecTerminateParams;
} | {
    "method": "command/exec/resize";
    id: RequestId;
    params: CommandExecResizeParams;
} | {
    "method": "config/read";
    id: RequestId;
    params: ConfigReadParams;
} | {
    "method": "externalAgentConfig/detect";
    id: RequestId;
    params: ExternalAgentConfigDetectParams;
} | {
    "method": "externalAgentConfig/import";
    id: RequestId;
    params: ExternalAgentConfigImportParams;
} | {
    "method": "externalAgentConfig/import/readHistories";
    id: RequestId;
    params: undefined;
} | {
    "method": "config/value/write";
    id: RequestId;
    params: ConfigValueWriteParams;
} | {
    "method": "config/batchWrite";
    id: RequestId;
    params: ConfigBatchWriteParams;
} | {
    "method": "configRequirements/read";
    id: RequestId;
    params: undefined;
} | {
    "method": "account/read";
    id: RequestId;
    params: GetAccountParams;
} | {
    "method": "getConversationSummary";
    id: RequestId;
    params: GetConversationSummaryParams;
} | {
    "method": "gitDiffToRemote";
    id: RequestId;
    params: GitDiffToRemoteParams;
} | {
    "method": "getAuthStatus";
    id: RequestId;
    params: GetAuthStatusParams;
} | {
    "method": "fuzzyFileSearch";
    id: RequestId;
    params: FuzzyFileSearchParams;
};

type FuzzyFileSearchMatchType = "file" | "directory";

/**
 * Superset of [`codex_file_search::FileMatch`]
 */
type FuzzyFileSearchResult = {
    root: string;
    path: string;
    match_type: FuzzyFileSearchMatchType;
    file_name: string;
    score: number;
    indices: Array<number> | null;
};

type FuzzyFileSearchSessionCompletedNotification = {
    sessionId: string;
};

type FuzzyFileSearchSessionUpdatedNotification = {
    sessionId: string;
    query: string;
    files: Array<FuzzyFileSearchResult>;
};

type InitializeResponse = {
    userAgent: string;
    /**
     * Absolute path to the server's $CODEX_HOME directory.
     */
    codexHome: AbsolutePathBuf;
    /**
     * Platform family for the running app-server target, for example
     * `"unix"` or `"windows"`.
     */
    platformFamily: string;
    /**
     * Operating system for the running app-server target, for example
     * `"macos"`, `"linux"`, or `"windows"`.
     */
    platformOs: string;
};

/**
 * Notification sent from the server to the client.
 */
type ServerNotification = {
    "method": "error";
    "params": ErrorNotification;
} | {
    "method": "thread/started";
    "params": ThreadStartedNotification;
} | {
    "method": "thread/status/changed";
    "params": ThreadStatusChangedNotification;
} | {
    "method": "thread/archived";
    "params": ThreadArchivedNotification;
} | {
    "method": "thread/deleted";
    "params": ThreadDeletedNotification;
} | {
    "method": "thread/unarchived";
    "params": ThreadUnarchivedNotification;
} | {
    "method": "thread/closed";
    "params": ThreadClosedNotification;
} | {
    "method": "skills/changed";
    "params": SkillsChangedNotification;
} | {
    "method": "thread/name/updated";
    "params": ThreadNameUpdatedNotification;
} | {
    "method": "thread/goal/updated";
    "params": ThreadGoalUpdatedNotification;
} | {
    "method": "thread/goal/cleared";
    "params": ThreadGoalClearedNotification;
} | {
    "method": "thread/settings/updated";
    "params": ThreadSettingsUpdatedNotification;
} | {
    "method": "thread/tokenUsage/updated";
    "params": ThreadTokenUsageUpdatedNotification;
} | {
    "method": "turn/started";
    "params": TurnStartedNotification;
} | {
    "method": "hook/started";
    "params": HookStartedNotification;
} | {
    "method": "turn/completed";
    "params": TurnCompletedNotification;
} | {
    "method": "hook/completed";
    "params": HookCompletedNotification;
} | {
    "method": "turn/diff/updated";
    "params": TurnDiffUpdatedNotification;
} | {
    "method": "turn/plan/updated";
    "params": TurnPlanUpdatedNotification;
} | {
    "method": "item/started";
    "params": ItemStartedNotification;
} | {
    "method": "item/autoApprovalReview/started";
    "params": ItemGuardianApprovalReviewStartedNotification;
} | {
    "method": "item/autoApprovalReview/completed";
    "params": ItemGuardianApprovalReviewCompletedNotification;
} | {
    "method": "item/completed";
    "params": ItemCompletedNotification;
} | {
    "method": "rawResponseItem/completed";
    "params": RawResponseItemCompletedNotification;
} | {
    "method": "item/agentMessage/delta";
    "params": AgentMessageDeltaNotification;
} | {
    "method": "item/plan/delta";
    "params": PlanDeltaNotification;
} | {
    "method": "command/exec/outputDelta";
    "params": CommandExecOutputDeltaNotification;
} | {
    "method": "process/outputDelta";
    "params": ProcessOutputDeltaNotification;
} | {
    "method": "process/exited";
    "params": ProcessExitedNotification;
} | {
    "method": "item/commandExecution/outputDelta";
    "params": CommandExecutionOutputDeltaNotification;
} | {
    "method": "item/commandExecution/terminalInteraction";
    "params": TerminalInteractionNotification;
} | {
    "method": "item/fileChange/outputDelta";
    "params": FileChangeOutputDeltaNotification;
} | {
    "method": "item/fileChange/patchUpdated";
    "params": FileChangePatchUpdatedNotification;
} | {
    "method": "serverRequest/resolved";
    "params": ServerRequestResolvedNotification;
} | {
    "method": "item/mcpToolCall/progress";
    "params": McpToolCallProgressNotification;
} | {
    "method": "mcpServer/oauthLogin/completed";
    "params": McpServerOauthLoginCompletedNotification;
} | {
    "method": "mcpServer/startupStatus/updated";
    "params": McpServerStatusUpdatedNotification;
} | {
    "method": "account/updated";
    "params": AccountUpdatedNotification;
} | {
    "method": "account/rateLimits/updated";
    "params": AccountRateLimitsUpdatedNotification;
} | {
    "method": "app/list/updated";
    "params": AppListUpdatedNotification;
} | {
    "method": "remoteControl/status/changed";
    "params": RemoteControlStatusChangedNotification;
} | {
    "method": "externalAgentConfig/import/progress";
    "params": ExternalAgentConfigImportProgressNotification;
} | {
    "method": "externalAgentConfig/import/completed";
    "params": ExternalAgentConfigImportCompletedNotification;
} | {
    "method": "fs/changed";
    "params": FsChangedNotification;
} | {
    "method": "item/reasoning/summaryTextDelta";
    "params": ReasoningSummaryTextDeltaNotification;
} | {
    "method": "item/reasoning/summaryPartAdded";
    "params": ReasoningSummaryPartAddedNotification;
} | {
    "method": "item/reasoning/textDelta";
    "params": ReasoningTextDeltaNotification;
} | {
    "method": "thread/compacted";
    "params": ContextCompactedNotification;
} | {
    "method": "model/rerouted";
    "params": ModelReroutedNotification;
} | {
    "method": "model/verification";
    "params": ModelVerificationNotification;
} | {
    "method": "turn/moderationMetadata";
    "params": TurnModerationMetadataNotification;
} | {
    "method": "model/safetyBuffering/updated";
    "params": ModelSafetyBufferingUpdatedNotification;
} | {
    "method": "warning";
    "params": WarningNotification;
} | {
    "method": "guardianWarning";
    "params": GuardianWarningNotification;
} | {
    "method": "deprecationNotice";
    "params": DeprecationNoticeNotification;
} | {
    "method": "configWarning";
    "params": ConfigWarningNotification;
} | {
    "method": "fuzzyFileSearch/sessionUpdated";
    "params": FuzzyFileSearchSessionUpdatedNotification;
} | {
    "method": "fuzzyFileSearch/sessionCompleted";
    "params": FuzzyFileSearchSessionCompletedNotification;
} | {
    "method": "thread/realtime/started";
    "params": ThreadRealtimeStartedNotification;
} | {
    "method": "thread/realtime/itemAdded";
    "params": ThreadRealtimeItemAddedNotification;
} | {
    "method": "thread/realtime/transcript/delta";
    "params": ThreadRealtimeTranscriptDeltaNotification;
} | {
    "method": "thread/realtime/transcript/done";
    "params": ThreadRealtimeTranscriptDoneNotification;
} | {
    "method": "thread/realtime/outputAudio/delta";
    "params": ThreadRealtimeOutputAudioDeltaNotification;
} | {
    "method": "thread/realtime/sdp";
    "params": ThreadRealtimeSdpNotification;
} | {
    "method": "thread/realtime/error";
    "params": ThreadRealtimeErrorNotification;
} | {
    "method": "thread/realtime/closed";
    "params": ThreadRealtimeClosedNotification;
} | {
    "method": "windows/worldWritableWarning";
    "params": WindowsWorldWritableWarningNotification;
} | {
    "method": "windowsSandbox/setupCompleted";
    "params": WindowsSandboxSetupCompletedNotification;
} | {
    "method": "account/login/completed";
    "params": AccountLoginCompletedNotification$1;
};

/**
 * Curated TypeScript types for the Codex `app-server` JSON-RPC protocol.
 *
 * These are a faithful subset of what `codex app-server generate-ts` emits for
 * codex-cli 0.142.5 (the `v2` API). The COMPLETE generated type set is vendored
 * under `./protocol/generated/**` and re-exported from `./protocol/index.ts`
 * (run `pnpm codex:regen-protocol` after a Codex upgrade). This file tracks only
 * the subset the adapter constructs by hand; new work should import the generated
 * types from `./protocol/index.js` instead of growing this file.
 */

interface JsonRpcRequest {
    jsonrpc: '2.0';
    id: number | string;
    method: string;
    params?: unknown;
}
interface JsonRpcNotification {
    jsonrpc?: '2.0';
    method: string;
    params?: unknown;
}
interface JsonRpcResponse {
    jsonrpc?: '2.0';
    id: number | string;
    result?: unknown;
    error?: {
        code: number;
        message: string;
        data?: unknown;
    };
}
type IncomingMessage = JsonRpcResponse | (JsonRpcNotification & {
    id?: number | string;
});
interface ClientInfo {
    name: string;
    title: string | null;
    version: string;
}
interface InitializeParams {
    clientInfo: ClientInfo;
    capabilities: null;
}
type AskForApproval = 'untrusted' | 'on-failure' | 'on-request' | 'never';
type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';
interface ThreadStartParams {
    model?: string | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval | null;
    sandbox?: SandboxMode | null;
    /**
     * Additive developer-level instructions layered on top of Codex's base prompt (NOT
     * `baseInstructions`, which would replace it). Carries the workspace rules / preamble so they
     * apply to the whole thread. Present on `thread/start`, `thread/resume`, and `thread/fork` params
     * in the app-server protocol (see `protocol/generated/v2/`).
     */
    developerInstructions?: string | null;
}
interface Thread {
    id: string;
    sessionId: string;
}
interface ThreadStartResponse {
    thread: Thread;
    model: string;
    cwd: string;
}
type ThreadResumeResponse = ThreadStartResponse;
interface ModelListParams {
    cursor?: string | null;
    limit?: number | null;
    /** Include models hidden from the default picker. We pass `false`. */
    includeHidden?: boolean | null;
}
/** One reasoning-effort level a model supports. `reasoningEffort` is left as a
 * raw string so a future Codex effort (e.g. `minimal`/`xhigh`) round-trips. */
interface CodexReasoningEffortOption {
    reasoningEffort: string;
    description?: string;
}
/** A faithful subset of the codex `Model` shape relevant to the picker. */
interface CodexModel {
    id: string;
    model: string;
    displayName: string;
    description: string;
    hidden: boolean;
    supportedReasoningEfforts: CodexReasoningEffortOption[];
    defaultReasoningEffort: string;
    isDefault: boolean;
}
interface ModelListResponse {
    data: CodexModel[];
    nextCursor: string | null;
}
interface TurnStartParams {
    threadId: string;
    input: UserInput[];
    model?: string | null;
    approvalPolicy?: AskForApproval | null;
    effort?: ReasoningEffort | null;
}
interface TurnInterruptParams {
    threadId: string;
    turnId: string;
}
/**
 * A thin wrapper the adapter reads to pull the `ThreadItem` off an
 * `item/started` / `item/completed` notification. `ThreadItem` here is the
 * curated hand subset the item-mapping helpers are written against (see below);
 * the delta / usage / error / turn-completed notifications are NOT mirrored here
 * — normalize reads them off the generated `ServerNotification` union directly.
 */
interface ItemLifecycleNotification {
    item: ThreadItem;
    threadId: string;
    turnId: string;
}
/**
 * What a web search actually did. The `search` variant carries the issued
 * queries; `openPage`/`findInPage` carry the page the model went to. OpenAI's
 * hosted web search keeps the result documents model-internal, so this action
 * is the only searchable detail the protocol surfaces.
 */
type WebSearchAction = {
    type: 'search';
    query?: string | null;
    queries?: string[] | null;
} | {
    type: 'openPage';
    url?: string | null;
} | {
    type: 'findInPage';
    url?: string | null;
    pattern?: string | null;
} | {
    type: 'other';
};
/** One chunk of a dynamic tool call's output. */
type DynamicToolCallOutputContentItem = {
    type: 'inputText';
    text: string;
} | {
    type: 'inputImage';
    imageUrl: string;
};
/** Who initiated a `commandExecution` item. The model's own calls are `agent`. */
type CommandExecutionSource = 'agent' | 'userShell' | 'unifiedExecStartup' | 'unifiedExecInteraction';
/**
 * Codex's best-effort semantic parse of a shell command. A single command can
 * expand to several actions (e.g. a pipeline), so items carry an array. We use
 * these to label a shell card with what it actually did ("Read foo.ts") rather
 * than the raw argv.
 */
type CommandAction = {
    type: 'read';
    command: string;
    name: string;
    path: string;
} | {
    type: 'listFiles';
    command: string;
    path: string | null;
} | {
    type: 'search';
    command: string;
    query: string | null;
    path: string | null;
} | {
    type: 'unknown';
    command: string;
};
/** Subset of ThreadItem variants that rocky-proxy maps. */
type ThreadItem = {
    type: 'userMessage';
    id: string;
} | {
    type: 'agentMessage';
    id: string;
    text: string;
} | {
    type: 'plan';
    id: string;
    text: string;
} | {
    type: 'reasoning';
    id: string;
    summary: string[];
    content: string[];
} | {
    type: 'commandExecution';
    id: string;
    command: string;
    /** The command's working directory (absolute when the server resolves it). */
    cwd?: string | null;
    /** Identifier for the underlying PTY process, when one is attached. */
    processId?: string | null;
    /** Who issued the command — the agent, or a user-driven shell. */
    source?: CommandExecutionSource;
    status: string;
    /** Best-effort parse of what the command does (read/list/search/unknown). */
    commandActions?: CommandAction[];
    aggregatedOutput: string | null;
    exitCode: number | null;
    /** Execution time in milliseconds (present once the command finishes). */
    durationMs?: number | null;
} | {
    type: 'fileChange';
    id: string;
    changes: unknown[];
    status: string;
} | {
    type: 'mcpToolCall';
    id: string;
    server: string;
    tool: string;
    arguments: unknown;
    status: string;
    result: unknown;
    error: unknown;
    /** Execution time in milliseconds (present once the call finishes). */
    durationMs?: number | null;
} | {
    type: 'dynamicToolCall';
    id: string;
    namespace: string | null;
    tool: string;
    arguments: unknown;
    status: string;
    contentItems: DynamicToolCallOutputContentItem[] | null;
    success: boolean | null;
    /** Execution time in milliseconds (present once the call finishes). */
    durationMs?: number | null;
} | {
    type: 'collabAgentToolCall';
    id: string;
    tool: string;
    status: string;
    prompt: string | null;
} | {
    type: 'webSearch';
    id: string;
    query: string;
    action?: WebSearchAction | null;
} | {
    type: 'reasoningSummary';
    id: string;
};
interface CommandExecutionApprovalParams {
    threadId: string;
    turnId: string;
    itemId: string;
    command?: string | null;
    cwd?: string | null;
    reason?: string | null;
}
type CommandExecutionApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';
interface FileChangeApprovalParams {
    threadId: string;
    turnId: string;
    itemId: string;
    reason?: string | null;
}
type FileChangeApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';
interface ToolRequestUserInputParams {
    threadId: string;
    turnId: string;
    itemId: string;
    questions: {
        id?: string;
        question: string;
        options: {
            label: string;
        }[];
    }[];
}
type AuthMode = 'apikey' | 'chatgpt' | 'chatgptAuthTokens' | 'agentIdentity';
interface GetAuthStatusResponse {
    authMethod: AuthMode | null;
    authToken: string | null;
    requiresOpenaiAuth: boolean | null;
}
type Account = {
    type: 'apiKey';
} | {
    type: 'chatgpt';
    email: string;
    planType: string;
} | {
    type: 'amazonBedrock';
};
interface GetAccountResponse {
    account: Account | null;
    requiresOpenaiAuth: boolean;
}
type LoginAccountParams = {
    type: 'apiKey';
    apiKey: string;
} | {
    type: 'chatgpt';
    codexStreamlinedLogin?: boolean;
} | {
    type: 'chatgptDeviceCode';
};
type LoginAccountResponse = {
    type: 'apiKey';
} | {
    type: 'chatgpt';
    loginId: string;
    authUrl: string;
} | {
    type: 'chatgptDeviceCode';
    loginId: string;
    verificationUrl: string;
    userCode: string;
};
interface CancelLoginAccountParams {
    loginId: string;
}
/** Pushed by the server (`account/login/completed`) when a login resolves. */
interface AccountLoginCompletedNotification {
    loginId: string | null;
    success: boolean;
    error: string | null;
}
interface RateLimitWindowSnapshot {
    usedPercent: number;
    windowDurationMins: number | null;
    resetsAt: number | null;
}
interface CreditsSnapshot {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string | null;
}
interface RateLimitSnapshot {
    limitId: string | null;
    limitName: string | null;
    primary: RateLimitWindowSnapshot | null;
    secondary: RateLimitWindowSnapshot | null;
    credits: CreditsSnapshot | null;
    planType: string | null;
}
interface GetAccountRateLimitsResponse {
    rateLimits: RateLimitSnapshot;
    rateLimitsByLimitId: {
        [key: string]: RateLimitSnapshot;
    } | null;
}

/**
 * Drives Codex authentication on the local machine over the `codex app-server`
 * JSON-RPC peer — the same interface the Codex UI uses. This gives rocky-proxy
 * the full ChatGPT device-code relay (we surface the verification URL + code,
 * the user authorizes anywhere, and the server pushes `account/login/completed`),
 * plus the account's real subscription rate-limit windows.
 *
 * A single app-server connection is created lazily and reused across calls.
 */
declare class CodexAuthController implements AuthController {
    private client;
    private connecting;
    private readonly pending;
    private latestRateLimits;
    /** Lazily spawn + initialize the app-server connection, reusing it thereafter. */
    private rpc;
    private onNotification;
    status(): Promise<AuthStatus>;
    startLogin(options?: LoginOptions): Promise<LoginStart>;
    /** Register a pending login keyed by id so the completion notification can settle it. */
    private track;
    awaitLogin(loginId?: string, signal?: AbortSignal): Promise<AuthStatus>;
    cancelLogin(loginId?: string): Promise<void>;
    setApiKey(key: string): Promise<AuthStatus>;
    rateLimits(): Promise<RateLimits | undefined>;
    logout(): Promise<void>;
}

/** The OpenAI Codex provider. Registered with the SDK facade as `'codex'`. */
declare class CodexProvider implements AgentProvider {
    readonly id = "codex";
    readonly auth: CodexAuthController;
    capabilities(): ProviderCapabilities;
    isAvailable(): Promise<boolean>;
    createSession(options: SessionOptions, handlers?: SessionHandlers): Promise<AgentSession>;
}

/** A live Codex session backed by `codex app-server` over JSON-RPC. */
declare class CodexSession implements AgentSession {
    private readonly client;
    private readonly handler;
    readonly provider = "codex";
    private threadId;
    private currentTurnId;
    private latestUsage;
    private modelOverride;
    private effortOverride;
    private approvalOverride;
    private readonly output;
    private constructor();
    /** Spawn the app-server, initialize, and start (or resume) a thread. */
    static start(options: SessionOptions, handler?: PermissionHandler): Promise<CodexSession>;
    private init;
    get id(): string | undefined;
    get events(): AsyncIterable<RockyEvent>;
    private onNotification;
    send(input: SendInput): void;
    /**
     * Surface non-fatal attachment issues (documents with no inlineable text,
     * images that failed to stage) as user-visible, session-alive errors. Shared by
     * {@link send} and {@link steer} so both paths give the same feedback.
     */
    private emitAttachmentIssues;
    steer(input: SendInput): Promise<void>;
    fork(): Promise<{
        threadId: string;
    }>;
    rollback(numTurns: number): Promise<void>;
    compact(): Promise<void>;
    interrupt(): Promise<void>;
    setModel(model?: string): Promise<void>;
    setEffort(effort?: ReasoningEffort$2): Promise<void>;
    setPermissionMode(mode: PermissionMode): Promise<void>;
    usage(): Promise<Usage | undefined>;
    account(): Promise<AccountInfo | undefined>;
    listModels(): Promise<ModelDescriptor[]>;
    close(): Promise<void>;
}

/**
 * Typed bridge for the Codex `app-server` JSON-RPC surface.
 *
 * `ParamsFor` is derived directly from the generated `ClientRequest` union, so
 * it is always complete after a regen. Responses need a hand-maintained map:
 * `generate-ts` emits per-method `*Response.ts` files but **no** response union
 * keyed by method (Fact A), so {@link CodexResponseMap} is the single place that
 * ties a method name to its response type. Methods absent from the map resolve
 * to `unknown` via {@link ResponseFor}; tighten them as the adapter starts using
 * their results.
 */

/** Every client→server method name (auto-derived from the generated union). */
type CodexMethod = ClientRequest['method'];
/** Params type for a given method (auto-derived; always complete after a regen). */
type ParamsFor<M extends CodexMethod> = Extract<ClientRequest, {
    method: M;
}>['params'];
/** Every server→client notification method name (auto-derived from the generated union). */
type NotifMethod = ServerNotification['method'];
/**
 * Params type for a given server notification method, derived directly from the
 * generated `ServerNotification` discriminated union — the exact wire shape, no
 * hand-maintained map. Pair a `method` with its `params` and switch on `method`
 * to get each arm's `params` narrowed to the correct type; this is what makes a
 * wrong field access a compile error instead of a silent runtime `undefined`.
 */
type NotifParamsFor<M extends NotifMethod> = Extract<ServerNotification, {
    method: M;
}>['params'];
/**
 * Method → response type. Precise for the methods the adapter consumes the
 * result of; everything else falls through to `unknown` (still callable, just
 * untyped return). Extend as new methods are driven with typed results.
 */
interface CodexResponseMap {
    initialize: InitializeResponse;
    'thread/start': ThreadStartResponse$1;
    'thread/resume': ThreadResumeResponse$1;
    'thread/fork': ThreadForkResponse;
    'thread/rollback': ThreadRollbackResponse;
    'thread/compact/start': ThreadCompactStartResponse;
    'turn/start': TurnStartResponse;
    'turn/steer': TurnSteerResponse;
    'turn/interrupt': TurnInterruptResponse;
    'model/list': ModelListResponse$1;
    'account/read': GetAccountResponse$1;
    'account/rateLimits/read': GetAccountRateLimitsResponse$1;
    'account/login/start': LoginAccountResponse$1;
    'account/login/cancel': CancelLoginAccountResponse;
    'account/logout': LogoutAccountResponse;
}
/** Response type for a method — precise if mapped, otherwise `unknown`. */
type ResponseFor<M extends CodexMethod> = M extends keyof CodexResponseMap ? CodexResponseMap[M] : unknown;

/**
 * A complete, typed client for the Codex `app-server` — the package's
 * "every method supported" surface for the app-server-global methods that are
 * NOT thread/turn-scoped (those live on {@link CodexSession}).
 *
 * {@link call} reaches ANY of codex-cli 0.142.5's client methods with typed
 * params + response (derived from the vendored generated `ClientRequest` union
 * and the `methods.ts` response map), so completeness does not depend on
 * hand-writing 90 wrappers. The grouped helpers below are ergonomic shortcuts
 * for the common domains; everything else is `client.call('<method>', params)`.
 *
 * Spawns and initializes its own app-server connection (mirroring
 * {@link CodexAuthController}); call {@link close} when done.
 */
declare class CodexClient {
    private readonly rpc;
    private constructor();
    static start(options?: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
    }): Promise<CodexClient>;
    /**
     * Invoke ANY client→server method with typed params and a typed response.
     * This is the universal, always-complete entry point — a Codex version bump
     * that adds a method makes it immediately callable here (typed) after a regen.
     */
    call<M extends CodexMethod>(method: M, params: ParamsFor<M>): Promise<ResponseFor<M>>;
    close(): void;
    /** Thread lifecycle + history (non-turn-scoped). */
    readonly thread: {
        list: (p: ParamsFor<"thread/list">) => Promise<unknown>;
        read: (p: ParamsFor<"thread/read">) => Promise<unknown>;
        fork: (p: ParamsFor<"thread/fork">) => Promise<ThreadForkResponse>;
        rollback: (p: ParamsFor<"thread/rollback">) => Promise<ThreadRollbackResponse>;
        compactStart: (p: ParamsFor<"thread/compact/start">) => Promise<ThreadCompactStartResponse>;
        archive: (p: ParamsFor<"thread/archive">) => Promise<unknown>;
        unarchive: (p: ParamsFor<"thread/unarchive">) => Promise<unknown>;
        delete: (p: ParamsFor<"thread/delete">) => Promise<unknown>;
        setName: (p: ParamsFor<"thread/name/set">) => Promise<unknown>;
    };
    /** Jailed filesystem service. */
    readonly fs: {
        readFile: (p: ParamsFor<"fs/readFile">) => Promise<unknown>;
        writeFile: (p: ParamsFor<"fs/writeFile">) => Promise<unknown>;
        readDirectory: (p: ParamsFor<"fs/readDirectory">) => Promise<unknown>;
        getMetadata: (p: ParamsFor<"fs/getMetadata">) => Promise<unknown>;
        createDirectory: (p: ParamsFor<"fs/createDirectory">) => Promise<unknown>;
        remove: (p: ParamsFor<"fs/remove">) => Promise<unknown>;
        copy: (p: ParamsFor<"fs/copy">) => Promise<unknown>;
    };
    /** Standalone PTY exec surface (distinct from agent tool calls). */
    readonly command: {
        exec: (p: ParamsFor<"command/exec">) => Promise<unknown>;
        write: (p: ParamsFor<"command/exec/write">) => Promise<unknown>;
        terminate: (p: ParamsFor<"command/exec/terminate">) => Promise<unknown>;
        resize: (p: ParamsFor<"command/exec/resize">) => Promise<unknown>;
    };
    /** MCP server management. */
    readonly mcp: {
        statusList: (p: ParamsFor<"mcpServerStatus/list">) => Promise<unknown>;
        toolCall: (p: ParamsFor<"mcpServer/tool/call">) => Promise<unknown>;
        resourceRead: (p: ParamsFor<"mcpServer/resource/read">) => Promise<unknown>;
        oauthLogin: (p: ParamsFor<"mcpServer/oauth/login">) => Promise<unknown>;
    };
    /** Config + experimental features + permission profiles. */
    readonly config: {
        read: (p: ParamsFor<"config/read">) => Promise<unknown>;
        valueWrite: (p: ParamsFor<"config/value/write">) => Promise<unknown>;
        batchWrite: (p: ParamsFor<"config/batchWrite">) => Promise<unknown>;
        experimentalFeatureList: (p: ParamsFor<"experimentalFeature/list">) => Promise<unknown>;
        permissionProfileList: (p: ParamsFor<"permissionProfile/list">) => Promise<unknown>;
    };
    /** Account, usage, rate limits (complements CodexAuthController). */
    readonly account: {
        read: (p: ParamsFor<"account/read">) => Promise<GetAccountResponse$1>;
        usageRead: () => Promise<unknown>;
        rateLimitsRead: () => Promise<GetAccountRateLimitsResponse$1>;
        workspaceMessagesRead: () => Promise<unknown>;
    };
    /** Models + provider capabilities. */
    readonly model: {
        list: (p: ParamsFor<"model/list">) => Promise<ModelListResponse$1>;
        providerCapabilitiesRead: (p: ParamsFor<"modelProvider/capabilities/read">) => Promise<unknown>;
    };
    /** Skills, hooks, marketplace, plugins. */
    readonly skills: {
        list: (p: ParamsFor<"skills/list">) => Promise<unknown>;
        configWrite: (p: ParamsFor<"skills/config/write">) => Promise<unknown>;
        hooksList: (p: ParamsFor<"hooks/list">) => Promise<unknown>;
    };
    readonly marketplace: {
        add: (p: ParamsFor<"marketplace/add">) => Promise<unknown>;
        remove: (p: ParamsFor<"marketplace/remove">) => Promise<unknown>;
        upgrade: (p: ParamsFor<"marketplace/upgrade">) => Promise<unknown>;
        pluginList: (p: ParamsFor<"plugin/list">) => Promise<unknown>;
        appList: (p: ParamsFor<"app/list">) => Promise<unknown>;
    };
    /** Everything else Rocky uses ad hoc. */
    readonly misc: {
        fuzzyFileSearch: (p: ParamsFor<"fuzzyFileSearch">) => Promise<unknown>;
        gitDiffToRemote: (p: ParamsFor<"gitDiffToRemote">) => Promise<unknown>;
        getConversationSummary: (p: ParamsFor<"getConversationSummary">) => Promise<unknown>;
        getAuthStatus: (p: ParamsFor<"getAuthStatus">) => Promise<unknown>;
        feedbackUpload: (p: ParamsFor<"feedback/upload">) => Promise<unknown>;
    };
}

type NotificationHandler = (method: string, params: unknown) => void;
type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;
/**
 * Newline-delimited JSON-RPC 2.0 client over a child process's stdio.
 *
 * Talks to `codex app-server`. Each message is one JSON object per line.
 * Handles three inbound shapes: responses (have `id` + `result`/`error`),
 * server-initiated requests (have `id` + `method`, must be answered), and
 * notifications (have `method`, no `id`).
 */
declare class CodexRpcClient {
    private readonly proc;
    private readonly rl;
    private readonly pending;
    private nextId;
    private stderr;
    private closed;
    private notificationHandler;
    private serverRequestHandler;
    constructor(command?: string, args?: string[], options?: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
    });
    onNotification(handler: NotificationHandler): void;
    onServerRequest(handler: ServerRequestHandler): void;
    request<T = unknown>(method: string, params?: unknown): Promise<T>;
    /**
     * Typed request: `params` and the resolved value are derived from the
     * generated protocol (see {@link ParamsFor} / {@link ResponseFor}). Prefer
     * this over {@link request} for app-server methods so a Codex version bump
     * surfaces param/response drift at compile time. Methods whose response is not
     * yet mapped resolve to `unknown`.
     */
    call<M extends CodexMethod>(method: M, params: ParamsFor<M>): Promise<ResponseFor<M>>;
    notify(method: string, params?: unknown): void;
    close(): void;
    private write;
    private onLine;
    private dispatch;
    private onExit;
    private failAll;
}

/**
 * Disposition of every `ServerNotification` method: `'event'` = explicitly
 * handled in the switch below (mapped to a `RockyEvent`, or intentionally
 * dropped); `'raw'` = carried verbatim as a `raw` event (persisted, currently
 * invisible in the UI) so nothing is lost.
 *
 * `satisfies Record<ServerNotification['method'], …>` is the "always up to date"
 * guard: a Codex version that adds a notification method fails to compile here
 * until it is classified. Methods promoted to first-class events in a later wave
 * flip `'raw'` → `'event'` here and gain a `case` below.
 *
 * `thread/realtime/*` is opted out at `initialize` (see capabilities.ts) so it is
 * never delivered; it is still classified here to keep the record exhaustive.
 */
declare const NOTIFICATION_DISPOSITION: {
    'item/agentMessage/delta': "event";
    'item/reasoning/textDelta': "event";
    'item/reasoning/summaryTextDelta': "event";
    'item/reasoning/summaryPartAdded': "event";
    'item/started': "event";
    'item/completed': "event";
    'item/fileChange/patchUpdated': "event";
    'turn/plan/updated': "event";
    'thread/tokenUsage/updated': "event";
    'turn/completed': "event";
    'thread/compacted': "event";
    'turn/started': "event";
    error: "event";
    'item/commandExecution/outputDelta': "event";
    'turn/diff/updated': "event";
    warning: "event";
    guardianWarning: "event";
    deprecationNotice: "event";
    configWarning: "event";
    'model/rerouted': "event";
    'account/login/completed': "raw";
    'account/rateLimits/updated': "raw";
    'account/updated': "raw";
    'app/list/updated': "raw";
    'command/exec/outputDelta': "raw";
    'externalAgentConfig/import/completed': "raw";
    'externalAgentConfig/import/progress': "raw";
    'fs/changed': "raw";
    'fuzzyFileSearch/sessionCompleted': "raw";
    'fuzzyFileSearch/sessionUpdated': "raw";
    'hook/completed': "raw";
    'hook/started': "raw";
    'item/autoApprovalReview/completed': "raw";
    'item/autoApprovalReview/started': "raw";
    'item/commandExecution/terminalInteraction': "raw";
    'item/fileChange/outputDelta': "raw";
    'item/mcpToolCall/progress': "raw";
    'item/plan/delta': "raw";
    'mcpServer/oauthLogin/completed': "raw";
    'mcpServer/startupStatus/updated': "raw";
    'model/safetyBuffering/updated': "raw";
    'model/verification': "raw";
    'process/exited': "raw";
    'process/outputDelta': "raw";
    'rawResponseItem/completed': "raw";
    'remoteControl/status/changed': "raw";
    'serverRequest/resolved': "raw";
    'skills/changed': "raw";
    'thread/archived': "raw";
    'thread/closed': "raw";
    'thread/deleted': "raw";
    'thread/goal/cleared': "raw";
    'thread/goal/updated': "raw";
    'thread/name/updated': "raw";
    'thread/realtime/closed': "raw";
    'thread/realtime/error': "raw";
    'thread/realtime/itemAdded': "raw";
    'thread/realtime/outputAudio/delta': "raw";
    'thread/realtime/sdp': "raw";
    'thread/realtime/started': "raw";
    'thread/realtime/transcript/delta': "raw";
    'thread/realtime/transcript/done': "raw";
    'thread/settings/updated': "raw";
    'thread/started': "raw";
    'thread/status/changed': "raw";
    'thread/unarchived': "raw";
    'turn/moderationMetadata': "raw";
    'windows/worldWritableWarning': "raw";
    'windowsSandbox/setupCompleted': "raw";
};
/**
 * Normalize one Codex app-server notification into {@link RockyEvent}s.
 *
 * `params` arrives as `unknown` off the JSON-RPC wire. We pair it with `method`
 * into the generated {@link ServerNotification} discriminated union with ONE
 * documented cast, then `switch (notif.method)` narrows `notif.params` to the
 * exact generated wire type in each arm — so a wrong field access is a compile
 * error, not a silent runtime `undefined`. (The `item/*` lifecycle arms read the
 * item off the curated hand `ItemLifecycleNotification` subset the mapping
 * helpers are written against.)
 *
 * Routing is exhaustive over {@link NOTIFICATION_DISPOSITION}: methods classified
 * `'event'` are mapped below; everything else (and any truly unknown method) is
 * carried as a `raw` event so nothing is ever silently dropped.
 *
 * `session_init` and `turn` interrupt tracking are handled by the session
 * (which has the `thread/start` response and the active turn id), not here.
 */
declare function normalizeCodexNotification(method: string, params: unknown): RockyEvent[];

/**
 * Route a Codex server-initiated request to the unified {@link PermissionHandler}
 * and return the JSON-RPC result the app-server expects.
 *
 * The switch is exhaustive over every `ServerRequest['method']` — the
 * `assertNever` default makes a Codex version bump that adds a server-request
 * fail to compile until it is handled here. Every branch returns a correctly
 * shaped reply so an unhandled request can never abort a turn with a `-32601`.
 * The sole exceptions are `attestation/generate` and
 * `account/chatgptAuthTokens/refresh`, which cannot be fulfilled without
 * fabricating tokens — those reply with a clear error (both are unreachable
 * under Rocky's declared capability posture / auth mode).
 */
declare function handleCodexServerRequest(method: string, params: unknown, handler: PermissionHandler): Promise<unknown>;

/** Map rocky-proxy's permission mode onto Codex's approval policy + sandbox. */
declare function mapPermissionMode(mode: PermissionMode | undefined): {
    approvalPolicy: AskForApproval;
    sandbox: SandboxMode;
};
/**
 * Build the `thread/start` params from provider-agnostic session options.
 *
 * **What Codex's `ThreadStartParams` supports:**
 * - `model` — model id.
 * - `cwd` — working directory.
 * - `approvalPolicy` / `sandbox` — derived from `permissionMode`.
 *
 * - `systemPrompt` — mapped to Codex's `developerInstructions` (additive; see
 *   {@link developerInstructionsFrom}). Applied on `thread/start` AND `thread/resume` so it re-applies
 *   whole-conversation on every spawn/resume.
 *
 * **Intentionally not mapped (no protocol field in the Codex app-server):**
 * - `allowedTools` / `disallowedTools` — Codex has no per-session tool-filter API.
 * - `agents` — subagent definitions are not a `thread/start` param.
 * - `skills` — Codex does not support skills (`skills: false` in capabilities).
 *
 * **Per-turn overrides (applied by `CodexSession.send()`):**
 * - `effort` — seeded from `SessionOptions.effort` at init, then overridable via `setEffort()`.
 *   The Codex protocol accepts `effort` on `TurnStartParams`, not `ThreadStartParams`.
 */
declare function buildThreadStartParams(opts: SessionOptions): ThreadStartParams;

export { type Account, type AccountLoginCompletedNotification, type AskForApproval, type AuthMode, type CancelLoginAccountParams, type ClientInfo, CodexAuthController, CodexClient, type CodexMethod, type CodexModel, CodexProvider, type CodexReasoningEffortOption, CodexRpcClient, CodexSession, type CommandAction, type CommandExecutionApprovalDecision, type CommandExecutionApprovalParams, type CommandExecutionSource, type CreditsSnapshot, type DynamicToolCallOutputContentItem, type FileChangeApprovalDecision, type FileChangeApprovalParams, type GetAccountRateLimitsResponse, type GetAccountResponse, type GetAuthStatusResponse, type IncomingMessage, type InitializeParams, type ItemLifecycleNotification, type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponse, type LoginAccountParams, type LoginAccountResponse, type ModelListParams, type ModelListResponse, NOTIFICATION_DISPOSITION, type NotifMethod, type NotifParamsFor, type ParamsFor, type RateLimitSnapshot, type RateLimitWindowSnapshot, type ReasoningEffort, type ResponseFor, type SandboxMode, type Thread, type ThreadItem, type ThreadResumeResponse, type ThreadStartParams, type ThreadStartResponse, type ToolRequestUserInputParams, type TurnInterruptParams, type TurnStartParams, type WebSearchAction, buildThreadStartParams, handleCodexServerRequest, mapPermissionMode, normalizeCodexNotification };
