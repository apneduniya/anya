/**
 * The fixed capability catalog and its resolution (ADR 0008).
 *
 * Fully custom role tiers (the user's explicit choice over a fixed shared
 * hierarchy) mean capabilities can no longer be decided by matching a tier's
 * *name* — `"organiser"` has no meaning once tier names are arbitrary
 * per-organization strings. What replaces name-matching: the set of things
 * Anya can actually do is fixed and code-owned (this file); which tier holds
 * which of those things is organization data (`role_tiers.capabilities`).
 *
 * These keys are the same seven intents `agents/architecture/permissions-and-intents.md`
 * already named — that page's `CAPABILITIES[role]` constant is superseded by
 * this module, not duplicated by it.
 */
import { and, eq, isNull, or } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { roleGrants, roleTiers } from "../db/schema.js";
import type { Jid } from "../transport/types.js";

export const CAPABILITY_KEYS = [
  /** What's happening, who owns what. */
  "ask_status",
  /** `whatdoyouknow`, `forget` (model-callable tools, not slash commands) — a
   * person's own memory record. */
  "ask_own_memory",
  /** Event analytics, aggregates only — no per-person breakdown. */
  "ask_insight_summary",
  /** Event analytics, full detail including per-person breakdowns. A tier
   * granting this without ask_insight_summary is a config mistake this
   * module does not correct for — see the header note on explicit mapping. */
  "ask_insight_full",
  /** Create/edit tasks, assign owners — whichever task-tracking app the
   * organization actually connected (Notion originally, but never assumed;
   * AGENTS.md rule 4). Key name predates that generalisation; not renamed
   * without a reason to touch every seeded org profile that already sets it. */
  "notion_write",
  /** Post to LinkedIn / X / Instagram. Irreversible and public — see
   * permissions-and-intents.md on why this stays the most tightly held key. */
  "publish_social",
  /**
   * Counts as "the organiser role" for memory and workspace visibility:
   * unlocks every `"organisers"`-scope memory row org-wide (`scope/
   * visible.ts`'s `case "organisers"`), not just the holder's own, and
   * feeds the same `isOrganiser` flag into `canAccessWorkspace`.
   *
   * The name promises more than this — "change event dates, cancel,
   * override a proactive rule" was this key's original description, but no
   * such tool exists anywhere in this codebase (verified 2026-08-16: no
   * `events` table, nothing in `tools/`/`agent/`/`scheduler/` that changes
   * or cancels an event). That feature was designed once, never built, and
   * the key's own description was never corrected to describe what it
   * actually gates today. Does **not** grant any exception for reading a
   * private DM through chat-history search — that bypass existed once and
   * was deliberately removed 2026-08-12 ("the largest privacy surface in
   * the system", `archive/repository.ts`'s own `ArchiveAsker` doc comment)
   * — a claim that used to be documented here and in AGENTS.md, corrected
   * the same day this note was added.
   */
  "event_admin",
  /** Widen a memory's scope (e.g. private -> group). */
  "memory_promote",
  /** Query a `rapport`-kind memory ABOUT SOMEONE ELSE. Never gates a
   * person's own record — self-inspection (`whatdoyouknow`) always shows a
   * subject their own rapport rows regardless of this capability
   * (agents/architecture/memory.md, "the rapport exception"). */
  "ask_rapport_memory",
  /**
   * Grant or revoke an *existing* role tier — including the bulk "make
   * everyone in this group a core member" path (plan 0001 §6b). Write-
   * classified, so every use routes through the confirmation gate like any
   * other write.
   *
   * Holding this key is necessary but never sufficient: `role_tiers.rank`
   * bounds it. You may only assign a tier strictly below your own rank — the
   * Discord rule — so the key answers "may you manage roles at all" and the
   * rank answers "which ones". Two independent checks, because a single
   * unbounded "can manage roles" permission is exactly how a mid-level
   * holder mints a senior one.
   *
   * Does **not** cover creating or re-ranking a tier itself, deliberately —
   * `tools/roles/server.ts` never implements that path (plan 0001's
   * R23–R32); minting a new capability set is a materially riskier feature
   * than assigning an existing, reviewed one, and `scripts/seed-organization.ts`
   * remains the only way a tier's own capabilities are defined.
   */
  "manage_roles",
  /** Search the raw chat/attachment archive (`archive/repository.ts`) —
   * gates whether the tool exists at all; every real seed profile so far
   * happens to grant it to every tier, but that's a profile convention,
   * not something this key's own mounting gate enforces. The real
   * protection is inside the query itself, not this key: a group message
   * is visible to any asker; a DM message is visible **only to its own
   * participant, no exception** — `event_admin` does **not** widen this.
   * A DM-visibility bypass for an organiser-like role existed once and was
   * deliberately removed 2026-08-12 as "the largest privacy surface in the
   * system" (`archive/repository.ts`'s own `ArchiveAsker` doc comment);
   * this comment previously (wrongly) still described that removed
   * behavior as current, corrected 2026-08-16. */
  "ask_chat_history",
  /**
   * Run a real shell command via Claude Code's own native `Bash` tool,
   * sandboxed (plan 0005 Phase 4). The single highest-risk capability in
   * this catalog — an active primitive that runs arbitrary commands, not a
   * passive store — so unlike `ask_chat_history` this is never universally
   * granted; an org profile must deliberately assign it.
   *
   * Every call is confirmation-gated unconditionally (`agent/permissions.ts`
   * classifies `Bash` as `"write"` with no read-tier carve-out) — distinct
   * from every MCP-backed primitive here, which splits read/write per tool.
   * Parsing arbitrary shell syntax to tell a safe read (`ls`, `cat`) from a
   * destructive one reliably is its own hard, easy-to-get-subtly-wrong
   * problem; failing every call closed to a confirmation is the same
   * "unreviewed name defaults to write" posture ADR 0011 §4 already commits
   * to elsewhere, applied to the one tool where "unreviewed" is permanent
   * by nature rather than a gap waiting to be closed.
   */
  "use_shell",
] as const;

export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

const CAPABILITY_KEY_SET: ReadonlySet<string> = new Set(CAPABILITY_KEYS);

function isCapabilityKey(value: string): value is CapabilityKey {
  return CAPABILITY_KEY_SET.has(value);
}

/**
 * Unions capabilities across every currently-active (non-revoked) grant a
 * contact holds, for a given organization and optional domain context.
 *
 * `domainId` absent → only org-wide grants count (e.g. `/whatdoyouknow`,
 * asked with no domain in play). `domainId` present → org-wide grants AND
 * grants scoped to that specific domain both count — a top lead's org-wide
 * grant should still cover a Web3-tagged action; a Web3-only grant should
 * not leak into a Design-tagged one.
 *
 * Stale or unrecognised keys in a tier's stored `capabilities` (e.g. from an
 * organization's config that referenced a capability later removed from the
 * catalog) are silently dropped by `isCapabilityKey`, not thrown on — a
 * config drift here should degrade permissions, not crash a message handler.
 */
export async function resolveCapabilities(
  db: Db,
  organizationId: string,
  contactJid: Jid,
  domainId?: string,
): Promise<ReadonlySet<CapabilityKey>> {
  const domainCondition = domainId
    ? or(isNull(roleGrants.domainId), eq(roleGrants.domainId, domainId))
    : isNull(roleGrants.domainId);

  const rows = await db
    .select({ capabilities: roleTiers.capabilities })
    .from(roleGrants)
    .innerJoin(roleTiers, eq(roleGrants.roleTierId, roleTiers.id))
    .where(
      and(
        eq(roleGrants.organizationId, organizationId),
        eq(roleGrants.contactJid, contactJid),
        isNull(roleGrants.revokedAt),
        domainCondition,
      ),
    );

  const granted = new Set<CapabilityKey>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row.capabilities)) {
      if (value && isCapabilityKey(key)) granted.add(key);
    }
  }
  return granted;
}

/**
 * Every role tier a contact currently holds, in **any** domain — what a
 * `role`-subject grant is matched against (plan 0001 §4.1b, S14/S15).
 *
 * Separate from `resolveCapabilities` rather than folded into it, even though
 * both walk the same join: that function deliberately collapses tiers into a
 * flat capability set, because *which* tier granted a key is irrelevant to
 * whether the key is held. Grant matching needs the opposite — the tier
 * identity itself, with the capabilities discarded.
 *
 * **Domain is deliberately ignored here, unlike `resolveCapabilities`.** That
 * asymmetry is not an oversight, it follows from the schema:
 * `scope_grants.subject_role_tier_id` names a tier with no domain qualifier, so
 * a role grant means "anyone holding this tier", full stop. Filtering by domain
 * would make the Design domain lead miss a grant addressed to their own tier,
 * which is a silent under-match — the row simply never appears and nothing
 * reports why. If per-domain role grants are wanted later, the *grant* needs a
 * domain column; it is not something this query can decide.
 */
export async function loadHeldRoleTierIds(
  db: Db,
  organizationId: string,
  contactJid: Jid,
): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ roleTierId: roleGrants.roleTierId })
    .from(roleGrants)
    .where(
      and(
        eq(roleGrants.organizationId, organizationId),
        eq(roleGrants.contactJid, contactJid),
        isNull(roleGrants.revokedAt),
      ),
    );

  return new Set(rows.map((r) => r.roleTierId));
}
