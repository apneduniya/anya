/** Normalized token/cost usage. Fields are optional because providers differ. */
export interface Usage {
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
export interface AccountInfo {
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
export interface McpServerStatus {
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
export interface McpSetServersResult {
  /** Names of servers that were newly connected. */
  added: string[];
  /** Names of servers that were disconnected and removed. */
  removed: string[];
  /** Per-server connection errors, keyed by server name. */
  errors: Record<string, string>;
}

/** One rolling usage window against a subscription rate limit. */
export interface RateLimitWindow {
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
export interface RateLimits {
  /** Shorter rolling window (Codex's primary, typically 5-hour). */
  primary?: RateLimitWindow;
  /** Longer rolling window (Codex's secondary, typically weekly). */
  secondary?: RateLimitWindow;
  /** Claude Team premium's Sonnet-only weekly window, when exposed. */
  weeklySonnet?: RateLimitWindow;
  /** Pay-as-you-go credit balance, when the plan exposes one. */
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string };
  /** Plan tier the limits apply to, e.g. 'plus' | 'pro' | 'team'. */
  planType?: string;
}
