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

// The turn-input union is the generated wire type — this file only references it
// (for the params the adapter builds); it is never re-declared here.
import type { UserInput } from './protocol/index.js';

// ── JSON-RPC envelopes ───────────────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc?: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc?: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type IncomingMessage = JsonRpcResponse | (JsonRpcNotification & { id?: number | string });

// ── Lifecycle ────────────────────────────────────────────────────────────────

export interface ClientInfo {
  name: string;
  title: string | null;
  version: string;
}

export interface InitializeParams {
  clientInfo: ClientInfo;
  capabilities: null;
}

export type AskForApproval = 'untrusted' | 'on-failure' | 'on-request' | 'never';
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

export interface ThreadStartParams {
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

export interface Thread {
  id: string;
  sessionId: string;
}

export interface ThreadStartResponse {
  thread: Thread;
  model: string;
  cwd: string;
}

export type ThreadResumeResponse = ThreadStartResponse;

// ── Model listing (`model/list`) ─────────────────────────────────────────────

export interface ModelListParams {
  cursor?: string | null;
  limit?: number | null;
  /** Include models hidden from the default picker. We pass `false`. */
  includeHidden?: boolean | null;
}

/** One reasoning-effort level a model supports. `reasoningEffort` is left as a
 * raw string so a future Codex effort (e.g. `minimal`/`xhigh`) round-trips. */
export interface CodexReasoningEffortOption {
  reasoningEffort: string;
  description?: string;
}

/** A faithful subset of the codex `Model` shape relevant to the picker. */
export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: CodexReasoningEffortOption[];
  defaultReasoningEffort: string;
  isDefault: boolean;
}

export interface ModelListResponse {
  data: CodexModel[];
  nextCursor: string | null;
}

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  model?: string | null;
  approvalPolicy?: AskForApproval | null;
  effort?: ReasoningEffort | null;
}

export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

// ── Notifications (server → client) ──────────────────────────────────────────

/**
 * A thin wrapper the adapter reads to pull the `ThreadItem` off an
 * `item/started` / `item/completed` notification. `ThreadItem` here is the
 * curated hand subset the item-mapping helpers are written against (see below);
 * the delta / usage / error / turn-completed notifications are NOT mirrored here
 * — normalize reads them off the generated `ServerNotification` union directly.
 */
export interface ItemLifecycleNotification {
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
export type WebSearchAction =
  | { type: 'search'; query?: string | null; queries?: string[] | null }
  | { type: 'openPage'; url?: string | null }
  | { type: 'findInPage'; url?: string | null; pattern?: string | null }
  | { type: 'other' };

/** One chunk of a dynamic tool call's output. */
export type DynamicToolCallOutputContentItem =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string };

/** Who initiated a `commandExecution` item. The model's own calls are `agent`. */
export type CommandExecutionSource =
  | 'agent'
  | 'userShell'
  | 'unifiedExecStartup'
  | 'unifiedExecInteraction';

/**
 * Codex's best-effort semantic parse of a shell command. A single command can
 * expand to several actions (e.g. a pipeline), so items carry an array. We use
 * these to label a shell card with what it actually did ("Read foo.ts") rather
 * than the raw argv.
 */
export type CommandAction =
  | { type: 'read'; command: string; name: string; path: string }
  | { type: 'listFiles'; command: string; path: string | null }
  | { type: 'search'; command: string; query: string | null; path: string | null }
  | { type: 'unknown'; command: string };

/** Subset of ThreadItem variants that rocky-proxy maps. */
export type ThreadItem =
  | { type: 'userMessage'; id: string }
  | { type: 'agentMessage'; id: string; text: string }
  | { type: 'plan'; id: string; text: string }
  | { type: 'reasoning'; id: string; summary: string[]; content: string[] }
  | {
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
    }
  | { type: 'fileChange'; id: string; changes: unknown[]; status: string }
  | {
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
    }
  | {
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
    }
  | { type: 'collabAgentToolCall'; id: string; tool: string; status: string; prompt: string | null }
  | { type: 'webSearch'; id: string; query: string; action?: WebSearchAction | null }
  | { type: 'reasoningSummary'; id: string };

// ── Server requests (server → client, must be answered) ──────────────────────

export interface CommandExecutionApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
}

export type CommandExecutionApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface FileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
}

export type FileChangeApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface ToolRequestUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: { id?: string; question: string; options: { label: string }[] }[];
}

// ── Auth / account ───────────────────────────────────────────────────────────

export type AuthMode = 'apikey' | 'chatgpt' | 'chatgptAuthTokens' | 'agentIdentity';

export interface GetAuthStatusResponse {
  authMethod: AuthMode | null;
  authToken: string | null;
  requiresOpenaiAuth: boolean | null;
}

export type Account =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email: string; planType: string }
  | { type: 'amazonBedrock' };

export interface GetAccountResponse {
  account: Account | null;
  requiresOpenaiAuth: boolean;
}

export type LoginAccountParams =
  | { type: 'apiKey'; apiKey: string }
  | { type: 'chatgpt'; codexStreamlinedLogin?: boolean }
  | { type: 'chatgptDeviceCode' };

export type LoginAccountResponse =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; loginId: string; authUrl: string }
  | { type: 'chatgptDeviceCode'; loginId: string; verificationUrl: string; userCode: string };

export interface CancelLoginAccountParams {
  loginId: string;
}

/** Pushed by the server (`account/login/completed`) when a login resolves. */
export interface AccountLoginCompletedNotification {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

// ── Rate limits (account/rateLimits/read + account/rateLimits/updated) ────────

export interface RateLimitWindowSnapshot {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface CreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface RateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: RateLimitWindowSnapshot | null;
  secondary: RateLimitWindowSnapshot | null;
  credits: CreditsSnapshot | null;
  planType: string | null;
}

export interface GetAccountRateLimitsResponse {
  rateLimits: RateLimitSnapshot;
  rateLimitsByLimitId: { [key: string]: RateLimitSnapshot } | null;
}
