/**
 * The anti-escalation rules for granting/revoking a role tier from chat
 * (plan 0001 §6b) — Discord's tested model, copied on purpose: *"you may
 * assign only roles positioned below your own highest role, and being an
 * administrator does not override the hierarchy."*
 *
 * Two independent checks, and both are required — one answers *may you
 * manage roles at all*, the other *which ones*:
 *
 * - **`manage_roles`** (a `CapabilityKey`, resolved the ordinary way).
 * - **`role_tiers.rank`** — strictly below the actor's own best rank, never
 *   equal. A domain lead cannot mint another domain lead; that takes an org
 *   lead. This file owns only the rank half; the capability half is
 *   `identity/capabilities.ts`'s existing `resolveCapabilities`.
 *
 * **Authority is resolved against the action's own target, never the
 * chat.** `resolveCapabilities` answers "which tools exist for this turn",
 * using the chat's domain — correct for exposing a tool, wrong the moment an
 * action *names* a different target. A Web3 domain lead, speaking in the
 * Web3 group, saying "make everyone in the Design group core" must be
 * re-checked against Design's domain, not Web3's — exactly the shape
 * `archive/repository.ts`'s `getVisibleAttachmentForMessage` already
 * re-enforces visibility for, on the same reasoning: a domain id supplied by
 * a tool call is an opaque string once it leaves the turn's own resolution,
 * and the capability set that justified exposing the tool says nothing
 * about the target the model eventually chose.
 */
import { and, eq, isNull, or } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { roleGrants, roleTiers } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { Jid } from "../transport/types.js";

/**
 * The actor's best (numerically lowest) rank among tiers held either
 * org-wide or in `targetDomainId` — never their best rank in some other
 * domain they happen to also hold something in (plan 0001, R29). `null`
 * means they hold nothing applicable to this domain at all, which must be
 * treated as "no authority here", not as rank `0`.
 *
 * Same "org-wide OR this exact domain" condition
 * `identity/capabilities.ts`'s `resolveCapabilities` already builds, reused
 * here rather than re-derived, because the two must never quietly diverge —
 * one decides which tools exist, the other decides which targets a tool call
 * may touch, and both need the identical notion of "applies to this domain".
 */
export async function loadBestRankForDomain(
  db: Db,
  organizationId: string,
  actorJid: Jid,
  targetDomainId: string | null,
  log?: Logger,
): Promise<number | null> {
  const domainCondition = targetDomainId
    ? or(isNull(roleGrants.domainId), eq(roleGrants.domainId, targetDomainId))
    : isNull(roleGrants.domainId);

  const rows = await db
    .select({ rank: roleTiers.rank })
    .from(roleGrants)
    .innerJoin(roleTiers, eq(roleGrants.roleTierId, roleTiers.id))
    .where(
      and(
        eq(roleGrants.organizationId, organizationId),
        eq(roleGrants.contactJid, actorJid),
        isNull(roleGrants.revokedAt),
        domainCondition,
      ),
    );

  const bestRank =
    rows.length === 0 ? null : Math.min(...rows.map((r) => r.rank));
  log?.debug(
    { organizationId, actorJid, targetDomainId, bestRank },
    "role-authority: resolved actor's best rank for this domain",
  );
  return bestRank;
}

/**
 * Strictly below, never equal — the user's explicit decision on record
 * (plan 0001 §6b), overriding that document's own earlier "allow equal"
 * recommendation: *"A domain lead cannot mint another domain lead; that
 * takes an org lead. Being the most privileged role does not exempt you
 * from the hierarchy, it only places you at the top of it."*
 *
 * `actorRank === null` (holds nothing applicable to this domain) can never
 * assign anything — there is no rank to compare "below" against.
 */
export function canAssignRank(
  actorRank: number | null,
  targetTierRank: number,
): boolean {
  if (actorRank === null) return false;
  return actorRank < targetTierRank;
}
