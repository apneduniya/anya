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
 * `CONNECTIONS_MCP_SERVER_NAME` — `write-allowlist.test.ts` asserts this by
 * construction (the rule set has exactly one entry, for a different
 * server), not merely by convention.
 *
 * **Two real gaps found and closed in adversarial review, 2026-08-22, the
 * day this shipped — both reachable with no crafted input, just an
 * ordinary group-chat call, and neither considered when this was first
 * written.** Recorded here rather than silently fixed, since both
 * contradict this file's own original stated invariant and the mistake is
 * worth remembering:
 *
 * 1. **Ambient scope blindness.** The original `isWriteFileWithoutScope`
 *    only refused a match when the call's own `scope` *argument* was
 *    present — but `tools/workspace/server.ts`'s `write_file` defaults to
 *    the turn's *ambient* workspace when `scope` is omitted
 *    (`workspace/scope.ts`'s `ambientWorkspaceScope`), which resolves to
 *    the **shared group workspace** for any turn that started in a group
 *    chat. So an ordinary `write_file({path: "scratch/x.md", content})`
 *    call — no `scope` argument, nothing adversarial about it — auto-
 *    allowed a write into a workspace every member of that group can read,
 *    with zero human confirmation. This directly contradicted the
 *    mechanism's own "your own disposable scratch space, never a shared
 *    workspace" framing. Fixed by requiring the turn's *ambient* scope
 *    itself to be `private` (`checkWriteAllowlist`'s new `ambientScope`
 *    parameter, threaded from `turn.ts` the same way `browserAmbientScope`
 *    already is for the analogous browser-tool classifier need) — a group
 *    turn now never matches this rule regardless of the call's own
 *    arguments, matching the same "a shared surface gets the stricter bar"
 *    posture `tools/browser/tool-classification.ts` already takes.
 * 2. **Un-canonicalized prefix matching.** `path.startsWith(prefix)` on the
 *    *raw*, unresolved string let `"scratch/../notes.md"` match (it
 *    literally starts with `"scratch/"` as characters) while actually
 *    resolving to `root/notes.md` — outside `scratch/` entirely, though
 *    still inside the scope's workspace root, so `workspace/paths.ts`'s own
 *    root-containment check would not have caught it either (it only
 *    guards the root boundary, not this rule's own narrower `scratch/`
 *    boundary). The plan doc's own scenario 7 asserted this was safe and
 *    was checking the wrong boundary. Fixed by normalizing the path
 *    (`path.posix.normalize`) and rejecting anything that still escapes
 *    upward after normalizing, *before* the prefix check ever runs —
 *    `normalizeRelativePath` below.
 *
 * A `write_file` call that also targets a **different, shared** workspace
 * scope (its optional `scope` argument — `tools/workspace/server.ts`) never
 * matches, even under an allowed path prefix and even from a private turn:
 * this mechanism is scoped to "your own disposable scratch space," not "any
 * workspace you've been granted access to," and a shared scope is exactly
 * the kind of more-than-one-person blast radius the operator decision above
 * draws the line at.
 */
import path from "node:path";
import { WORKSPACE_MCP_SERVER_NAME } from "../tools/workspace/server.js";
import type { ResourceScope } from "../scope/types.js";

export interface WriteAllowlistRule {
  readonly serverName: string;
  readonly toolName: string;
  readonly matches: (input: unknown) => boolean;
  /** Shown in the auto-allowed row's own description — see
   * `confirmation.ts`'s `recordAutoApprovedConfirmation`. */
  readonly reason: string;
}

/**
 * Normalizes a caller-supplied relative path and refuses anything that
 * doesn't stay put after normalizing — an absolute path, or a `..`-laden
 * one that resolves outside where it started (`"scratch/../notes.md"` →
 * `"notes.md"`, correctly no longer matching a `"scratch/"` prefix).
 * `path.posix` specifically, not the platform-native module: this string
 * comes from a JSON tool-call argument (model-generated, WhatsApp-adjacent),
 * never an OS path, and the real deployment target is always POSIX
 * regardless of what a contributor's own dev machine happens to be — using
 * `path.posix` keeps this deterministic across both.
 *
 * Returns `null` (never matches) for anything that doesn't normalize
 * cleanly, rather than trying to guess a "safe" interpretation — the same
 * fail-toward-asking-a-human posture this whole module already takes for a
 * thrown `matches()`.
 */
function normalizeRelativePath(rawPath: string): string | null {
  if (rawPath.length === 0 || path.posix.isAbsolute(rawPath)) return null;
  const normalized = path.posix.normalize(rawPath);
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

/**
 * Every prefix is required to end in `/` — defensively, here, not just at
 * the config layer (`config/index.ts`'s own transform already does this on
 * the real `ANYA_WRITE_ALLOWLIST_WORKSPACE_PREFIXES` path, but this
 * function's own contract shouldn't silently depend on every caller having
 * gone through that). Without this, a prefix of `"scratch"` (a plausible
 * operator typo — nothing about the env var's own name implies the
 * trailing slash is load-bearing) would also match `"scratch-secrets.md"`,
 * `"scratchpad-confidential.md"`, and anything else merely sharing the
 * string, not the directory.
 */
function normalizePrefix(prefix: string): string {
  return prefix.endsWith("/") ? prefix : `${prefix}/`;
}

function isWriteFileWithoutScope(
  prefixes: readonly string[],
  ambientScope: ResourceScope | null,
): (input: unknown) => boolean {
  const normalizedPrefixes = prefixes.map(normalizePrefix);
  return (input: unknown): boolean => {
    // A group turn's ambient workspace is the group's own *shared* one
    // (`workspace/scope.ts`'s `ambientWorkspaceScope`) — never eligible,
    // regardless of the call's own arguments. See this file's header,
    // finding 1.
    if (ambientScope?.kind !== "private") return false;
    if (typeof input !== "object" || input === null) return false;
    const record = input as Record<string, unknown>;
    // A targeted `scope` means this write reaches a workspace other than the
    // caller's own ambient one (possibly a group's shared workspace) — never
    // a match, regardless of path, per this file's own header.
    if (record.scope !== undefined && record.scope !== null) return false;
    const rawPath = record.path;
    if (typeof rawPath !== "string") return false;
    const normalizedPath = normalizeRelativePath(rawPath);
    if (normalizedPath === null) return false;
    return normalizedPrefixes.some((prefix) => normalizedPath.startsWith(prefix));
  };
}

/**
 * Built once per check rather than module-level, since the allowed path
 * prefixes are runtime config (`config.writeAllowlist.workspacePathPrefixes`),
 * not a compile-time constant — an operator can change them without a code
 * change, and this function is cheap enough to not need memoising.
 */
function buildRules(
  workspacePathPrefixes: readonly string[],
  ambientScope: ResourceScope | null,
): readonly WriteAllowlistRule[] {
  return [
    {
      serverName: WORKSPACE_MCP_SERVER_NAME,
      toolName: "write_file",
      matches: isWriteFileWithoutScope(workspacePathPrefixes, ambientScope),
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
 * `ambientScope` is the turn's own ambient `ResourceScope`
 * (`workspace/scope.ts`'s `ambientWorkspaceScope`, threaded from `turn.ts`
 * the same way `browserAmbientScope` already is for `classifyBrowserTool`'s
 * analogous need) — `null` when it genuinely could not be computed, which
 * this treats identically to "not private" (no match, ask a human), never
 * as a reason to assume the safer case.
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
  ambientScope: ResourceScope | null,
): string | null {
  if (!config.enabled) return null;
  const rules = buildRules(config.workspacePathPrefixes, ambientScope);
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
