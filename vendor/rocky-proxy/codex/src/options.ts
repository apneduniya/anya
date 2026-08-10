import type { PermissionMode, SessionOptions } from '@rocky-proxy/core';
import type { AskForApproval, SandboxMode, ThreadStartParams } from './protocol.js';

/** Map rocky-proxy's permission mode onto Codex's approval policy + sandbox. */
export function mapPermissionMode(mode: PermissionMode | undefined): {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
} {
  switch (mode) {
    case 'plan':
      // Untrusted = prompt for every action; pairs with a read-only sandbox at
      // thread start. Turn-level overrides only carry the approval policy.
      return { approvalPolicy: 'untrusted', sandbox: 'read-only' };
    case 'acceptEdits':
      return { approvalPolicy: 'on-failure', sandbox: 'workspace-write' };
    case 'bypassPermissions':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
    case 'default':
    default:
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
  }
}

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
export function buildThreadStartParams(opts: SessionOptions): ThreadStartParams {
  const { approvalPolicy, sandbox } = mapPermissionMode(opts.permissionMode);
  const developerInstructions = developerInstructionsFrom(opts.systemPrompt);
  return {
    model: opts.model ?? null,
    cwd: opts.cwd ?? null,
    approvalPolicy,
    sandbox,
    ...(developerInstructions ? { developerInstructions } : {}),
  };
}

/**
 * Extract the instructions text from the provider-agnostic `systemPrompt` option. Both forms (a bare
 * string, or `{ append }`) resolve to additive developer instructions for Codex — Codex has no base
 * vs. append distinction here, and we never want to REPLACE its base prompt.
 */
export function developerInstructionsFrom(
  systemPrompt: SessionOptions['systemPrompt']
): string | undefined {
  if (!systemPrompt) return undefined;
  const text = typeof systemPrompt === 'string' ? systemPrompt : systemPrompt.append;
  return text.trim() ? text : undefined;
}
