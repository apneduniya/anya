/**
 * A request from the agent to perform an action that requires approval.
 *
 * This is the superset of Claude's `canUseTool` callback input and Codex's
 * approval / user-input server requests, so a single {@link PermissionHandler}
 * answers both backends.
 */
export interface PermissionRequest {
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

export interface PermissionQuestion {
  id?: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

export interface PermissionRuleSuggestion {
  toolName: string;
  ruleContent?: string;
  behavior?: 'allow' | 'deny' | 'ask';
}

/** The decision returned for a {@link PermissionRequest}. */
export type PermissionDecision =
  | {
      behavior: 'allow';
      /** `'always'` persists a rule so future matching calls auto-allow. */
      scope?: 'once' | 'always';
      /** Replace the tool input before it runs (e.g. AskUserQuestion answers). */
      updatedInput?: Record<string, unknown>;
      /** Rules to persist when `scope: 'always'`. */
      rememberRules?: PermissionRuleSuggestion[];
    }
  | {
      behavior: 'deny';
      /** Message shown to the model explaining the denial. */
      message?: string;
      /** Abort the whole turn rather than just declining this call. */
      interrupt?: boolean;
    };

export type PermissionHandler = (
  req: PermissionRequest
) => Promise<PermissionDecision> | PermissionDecision;

/** Default handler used when none is supplied: deny everything that asks. */
export const denyAll: PermissionHandler = () => ({
  behavior: 'deny',
  message: 'No permission handler configured; denying by default.',
});
