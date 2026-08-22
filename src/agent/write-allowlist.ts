/**
 * Deterministic pre-approval for a write-classified tool call — plan 0008
 * §4, the tier of OpenClaw's confirmation model that actually transfers to
 * this codebase's write surface (see that plan's §2 for why the *other*
 * tier, an LLM auto-reviewer, does not: it has no safe non-circular member
 * once checked against every self-authored server's own gating rationale,
 * and real production data shows a genuine `write_file` decline an
 * auto-reviewer would plausibly have overridden).
 *
 * No model call anywhere in this file. A rule is a plain predicate over
 * already-known values (tool name, arguments, sender/chat), decided by an
 * operator ahead of time and checked in `permissions.ts`'s `decide()`
 * before the repeat-approval scan — narrower and faster than scanning
 * history, and legible: a human can read `WRITE_ALLOWLIST_RULES` and know
 * exactly what it does, with nothing to reverse-engineer from a model's
 * past behaviour.
 *
 * **Exactly one rule exists today, by design, not by omission.** Plan 0008
 * §4.2 walked every write-classified tool against its own documented
 * gating rationale and found only `write_file` (`tools/workspace/`) safe to
 * consider, and only under a caller-designated, disposable path prefix —
 * the one real production `write_file` decline
 * (`reports/browser-tab-closing-2026-08-21.md`) would not have matched
 * such a prefix, so this rule doesn't reopen that case. `forget` was
 * considered and dropped: recency lowers the *blast radius* of a wrong
 * auto-allow, not the *rate* of the misfire the gate exists to catch
 * (the model reading "forget it" as "erase that" rather than "never
 * mind") — if anything the two move together, since "never mind" is said
 * about something just stated.
 *
 * **`share`, `grant_role`/`revoke_role`/`add_or_update_member`, and every
 * `tools/connections/` tool are never candidates for this mechanism, full
 * stop — not a gap, an explicit operator decision (2026-08-22):** scope,
 * capability, and memory-sharing changes are this codebase's stated USP
 * and its security boundary, and "that should be handled by human only
 * (either via DM or group — whatever we have selected)." No rule in this
 * file may target `MEMORY_MCP_SERVER_NAME`, `ROLES_MCP_SERVER_NAME`, or
 * `CONNECTIONS_MCP_SERVER_NAME` — `write-allowlist.live.test.ts` asserts
 * this by construction (the rule set has exactly one entry, for a
 * different server), not merely by convention.
 *
 * A `write_file` call that also targets a **different, shared** workspace
 * scope (its optional `scope` argument — `tools/workspace/server.ts`) never
 * matches, even under an allowed path prefix: this mechanism is scoped to
 * "your own disposable scratch space," not "any workspace you've been
 * granted access to," and a shared scope is exactly the kind of
 * more-than-one-person blast radius the operator decision above draws the
 * line at.
 */
import { WORKSPACE_MCP_SERVER_NAME } from "../tools/workspace/server.js";

export interface WriteAllowlistRule {
  readonly serverName: string;
  readonly toolName: string;
  readonly matches: (input: unknown) => boolean;
  /** Shown in the auto-allowed row's own description — see
   * `confirmation.ts`'s `recordAutoApprovedConfirmation`. */
  readonly reason: string;
}

function isWriteFileWithoutScope(prefixes: readonly string[]): (input: unknown) => boolean {
  return (input: unknown): boolean => {
    if (typeof input !== "object" || input === null) return false;
    const record = input as Record<string, unknown>;
    // A targeted `scope` means this write reaches a workspace other than the
    // caller's own ambient one (possibly a group's shared workspace) — never
    // a match, regardless of path, per this file's own header.
    if (record.scope !== undefined && record.scope !== null) return false;
    const path = record.path;
    if (typeof path !== "string") return false;
    return prefixes.some((prefix) => path.startsWith(prefix));
  };
}

/**
 * Built once per check rather than module-level, since the allowed path
 * prefixes are runtime config (`config.writeAllowlist.workspacePathPrefixes`),
 * not a compile-time constant — an operator can change them without a code
 * change, and this function is cheap enough to not need memoising.
 */
function buildRules(workspacePathPrefixes: readonly string[]): readonly WriteAllowlistRule[] {
  return [
    {
      serverName: WORKSPACE_MCP_SERVER_NAME,
      toolName: "write_file",
      matches: isWriteFileWithoutScope(workspacePathPrefixes),
      reason: `workspace path under one of: ${workspacePathPrefixes.join(", ")}`,
    },
  ];
}

export interface WriteAllowlistConfig {
  readonly enabled: boolean;
  readonly workspacePathPrefixes: readonly string[];
}

/**
 * Returns the first matching rule's `reason`, or `null` if nothing matches
 * (including when the feature is disabled — checked here rather than at
 * each call site, so a disabled flag behaves identically to an empty rule
 * set everywhere this is called from).
 *
 * A rule's `matches()` throwing is treated as "no match", never as a match —
 * fails toward asking a human, matching this codebase's fail-safe-on-any-
 * doubt discipline (`classifyReply`, `relevance.ts`, `reply-directedness.ts`
 * all take the same posture for the analogous case).
 */
export function checkWriteAllowlist(
  config: WriteAllowlistConfig,
  deps: { log: { warn: (obj: Record<string, unknown>, msg: string) => void } },
  serverName: string | null,
  toolName: string,
  input: unknown,
): string | null {
  if (!config.enabled) return null;
  const rules = buildRules(config.workspacePathPrefixes);
  for (const rule of rules) {
    if (rule.serverName !== serverName || rule.toolName !== toolName) continue;
    try {
      if (rule.matches(input)) return rule.reason;
    } catch (err) {
      deps.log.warn(
        { err, serverName, toolName },
        "agent: a write-allowlist rule's matches() threw — treating as no match, asking a human as usual",
      );
      return null;
    }
  }
  return null;
}
