/**
 * The DB-facing half of reconciliation (ADR 0009): loading the "actual state"
 * `computePlan` (`plan.ts`) needs to diff against, and applying the resulting
 * `ReconciliationPlan`. `plan.ts` itself never imports the schema or touches
 * `Db` — kept pure and unit-testable without a database. This file is the one
 * place those two things meet.
 *
 * `db` and `clock` are parameters, not imports
 * (agents/conventions/typescript.md), matching `transport/repository.ts` and
 * `identity/sync.ts` — no vendor, no live process needed to test this.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import {
  contacts,
  directoryProfiles,
  domains,
  roleGrants,
  roleTiers,
} from "../db/schema.js";
import type { Clock } from "../lib/time.js";
import type { ExistingSyncGrant, ReconciliationPlan } from "./plan.js";

/**
 * Only this organization's rows, only currently-active ones —
 * `role_tiers_org_slug_key`/`domains_org_slug_key` are unique per
 * organization, never globally, so a slug on its own is meaningless outside
 * that scope (ADR 0008).
 */
export async function loadDomainIdBySlug(
  db: Db,
  organizationId: string,
): Promise<ReadonlyMap<string, string>> {
  const rows = await db
    .select({ id: domains.id, slug: domains.slug })
    .from(domains)
    .where(eq(domains.organizationId, organizationId));
  return new Map(rows.map((r) => [r.slug, r.id]));
}

export async function loadRoleTierIdBySlug(
  db: Db,
  organizationId: string,
): Promise<ReadonlyMap<string, string>> {
  const rows = await db
    .select({ id: roleTiers.id, slug: roleTiers.slug })
    .from(roleTiers)
    .where(eq(roleTiers.organizationId, organizationId));
  return new Map(rows.map((r) => [r.slug, r.id]));
}

/**
 * Deliberately filtered to `source: "directory_sync"` AND `revokedAt IS
 * NULL` right here at the query, not left to the caller to remember — this
 * is the one query in the whole pipeline that decides which grants a sync is
 * even allowed to see, and by extension touch. A `manual`-sourced grant (ADR
 * 0009: e.g. a top lead's own promotion decision) can never appear in this
 * result, so `computePlan` has no way to revoke or duplicate one even by
 * accident.
 */
export async function loadExistingSyncGrants(
  db: Db,
  organizationId: string,
): Promise<readonly ExistingSyncGrant[]> {
  const rows = await db
    .select({
      id: roleGrants.id,
      contactJid: roleGrants.contactJid,
      domainId: roleGrants.domainId,
      roleTierId: roleGrants.roleTierId,
    })
    .from(roleGrants)
    .where(
      and(
        eq(roleGrants.organizationId, organizationId),
        eq(roleGrants.source, "directory_sync"),
        isNull(roleGrants.revokedAt),
      ),
    );
  return rows as ExistingSyncGrant[];
}

export interface ApplyPlanResult {
  readonly contactsUpserted: number;
  readonly profilesUpserted: number;
  readonly grantsCreated: number;
  readonly grantsRevoked: number;
}

/**
 * Applies a `ReconciliationPlan` in one transaction — a crash partway leaves
 * the previous state intact rather than a half-migrated one, and the next
 * run (level-triggered, idempotent — `agents/architecture/reconciliation.md`)
 * simply recomputes and finishes the job.
 *
 * `sourceSystem` is a caller-supplied parameter, not read from config here —
 * same convention as `transport/repository.ts`'s `sourceVendor` argument:
 * this module doesn't know or care which `DirectorySource` produced the
 * rows, only that it's told a name to stamp on `directory_profiles`.
 *
 * Flagged rows (`plan.flaggedRows`) are the caller's responsibility to
 * report — this function only ever applies `contactUpserts`,
 * `profileUpserts`, `grantsToCreate`, and `grantsToRevoke`; a flagged row
 * still gets its contact/profile upsert (so Anya knows *something* about
 * that person even mid-review) but never a grant, because `plan.ts` already
 * excluded it from `grantsToCreate`.
 */
export async function applyPlan(
  db: Db,
  clock: Clock,
  organizationId: string,
  plan: ReconciliationPlan,
  sourceSystem: string,
): Promise<ApplyPlanResult> {
  const now = clock();

  return await db.transaction(async (tx) => {
    if (plan.contactUpserts.length > 0) {
      await tx
        .insert(contacts)
        .values(
          plan.contactUpserts.map((c) => ({
            jid: c.jid,
            pushName: c.pushName,
            lastSeenAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: contacts.jid,
          // Deliberately narrow, same reasoning as transport/repository.ts:
          // never touch waAdmin or anything grant-related from here.
          //
          // `coalesce` for the same reason that file uses it, and it matters
          // more here because this runs in bulk: `pushName` on `contacts` is a
          // WhatsApp platform fact learned from actual messages, not something
          // the sheet owns (the sheet's Name column owns
          // `directory_profiles.displayName`, set below). A blank Name cell
          // must not erase a push name we learned from the person's own
          // messages — especially since `agent/history.ts` falls back to the
          // JID, i.e. the phone number, when a name is missing.
          //
          // Note the contrast with the profile fields below, which *are*
          // assigned straight from `excluded`: those the sheet does own, and
          // clearing a cell there is a legitimate way to clear the value.
          // Level-triggered convergence (AGENTS.md rule 10) is the point of
          // this function, so `coalesce` would be wrong for them.
          set: {
            pushName: sql`coalesce(excluded.push_name, ${contacts.pushName})`,
            lastSeenAt: now,
          },
        });
    }

    if (plan.profileUpserts.length > 0) {
      await tx
        .insert(directoryProfiles)
        .values(
          plan.profileUpserts.map((p) => ({
            organizationId,
            contactJid: p.contactJid,
            displayName: p.displayName,
            bio: p.bio,
            socials: p.socials,
            domainId: p.domainId,
            roleTierId: p.roleTierId,
            domainRaw: p.domainRaw,
            roleRaw: p.roleRaw,
            sourceSystem,
            rawSourceData: p.rawSourceData,
            needsReview: p.needsReview,
            reviewReason: p.reviewReason,
            lastSyncedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [
            directoryProfiles.organizationId,
            directoryProfiles.contactJid,
          ],
          set: {
            displayName: sql`excluded.display_name`,
            bio: sql`excluded.bio`,
            socials: sql`excluded.socials`,
            domainId: sql`excluded.domain_id`,
            roleTierId: sql`excluded.role_tier_id`,
            domainRaw: sql`excluded.domain_raw`,
            roleRaw: sql`excluded.role_raw`,
            sourceSystem: sql`excluded.source_system`,
            rawSourceData: sql`excluded.raw_source_data`,
            needsReview: sql`excluded.needs_review`,
            reviewReason: sql`excluded.review_reason`,
            lastSyncedAt: now,
          },
        });
    }

    if (plan.grantsToRevoke.length > 0) {
      await tx
        .update(roleGrants)
        .set({ revokedAt: now })
        .where(
          inArray(
            roleGrants.id,
            plan.grantsToRevoke.map((g) => g.grantId),
          ),
        );
    }

    if (plan.grantsToCreate.length > 0) {
      await tx.insert(roleGrants).values(
        plan.grantsToCreate.map((g) => ({
          organizationId,
          contactJid: g.contactJid,
          domainId: g.domainId,
          roleTierId: g.roleTierId,
          reason: `directory sync (${sourceSystem})`,
          grantedBy: null,
          source: "directory_sync" as const,
        })),
      );
    }

    return {
      contactsUpserted: plan.contactUpserts.length,
      profilesUpserted: plan.profileUpserts.length,
      grantsCreated: plan.grantsToCreate.length,
      grantsRevoked: plan.grantsToRevoke.length,
    };
  });
}
