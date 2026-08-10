/**
 * Provider-agnostic configuration for creating a session.
 *
 * Each adapter maps the subset it supports onto its backend (Claude Agent SDK
 * options / Codex app-server params). Anything a backend does not understand is
 * ignored; use {@link SessionOptions.providerOptions} for backend-specific knobs.
 */
export interface SessionOptions {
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
  systemPrompt?: string | { append: string };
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
export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

export interface McpServerConfig {
  /** Transport. Defaults to `'stdio'` when a `command` is given, else `'http'`. */
  type?: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface AgentDefinition {
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
}
