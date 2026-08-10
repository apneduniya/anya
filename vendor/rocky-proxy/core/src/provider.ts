import type { AuthController, AuthStatus, LoginMethod } from './auth.js';
import type { RockyEvent } from './events.js';
import type { SendInput } from './messages.js';
import type { ModelDescriptor } from './models.js';
import type {
  McpServerConfig,
  SessionOptions,
  PermissionMode,
  ReasoningEffort,
} from './options.js';
import type { PermissionHandler } from './permissions.js';
import type {
  AccountInfo,
  McpServerStatus,
  McpSetServersResult,
  RateLimits,
  Usage,
} from './usage.js';

export type ProviderId = 'claude' | 'claude-cli' | 'codex' | (string & {});

/** What a provider can do, so the UI can adapt without backend-specific checks. */
export interface ProviderCapabilities {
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
export interface SessionHandlers {
  /** Answers approval / user-input requests. Defaults to deny-all if omitted. */
  onPermission?: PermissionHandler;
}

/**
 * A live conversation with one backend. Created via {@link AgentProvider.createSession}.
 *
 * The session is long-lived (streaming-input model): consume {@link events},
 * call {@link send} to start/continue turns, and {@link close} when done.
 */
export interface AgentSession {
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
  fork?(): Promise<{ threadId: string }>;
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
export interface AgentProvider {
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
export interface ProviderSnapshot {
  id: ProviderId;
  available: boolean;
  sessionSupported: boolean;
  capabilities: ProviderCapabilities;
  auth: AuthStatus;
  rateLimits?: RateLimits;
}
