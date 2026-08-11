/**
 * Upserts an `OrganizationProfile` into `organizations`/`domains`/`role_tiers` —
 * extracted out of `scripts/seed-organization.ts` so `src/transport/mock/fixtures.ts`
 * (the local testing environment's own self-contained seed) shares the exact
 * same upsert logic instead of a hand-copied twin that could drift from it.
 *
 * Idempotent by natural key (organization slug; domain/tier slug scoped to
 * that organization) — re-running with an edited profile is the intended
 * workflow, not a one-shot script (matches `scripts/seed-organization.ts`'s
 * own documented behaviour, unchanged by this extraction).
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import {
  chapterGroups,
  domains,
  organizations,
  roleTiers,
} from "../db/schema.js";
import type { OrganizationProfile } from "./organization-profile.js";
import type { Organization } from "./organization.js";

export async function seedOrganizationProfile(
  db: Db,
  profile: OrganizationProfile,
): Promise<Organization> {
  const creatorContacts = [...(profile.creatorContacts ?? [])];
  const [org] = await db
    .insert(organizations)
    .values({
      slug: profile.slug,
      name: profile.name,
      timezone: profile.timezone,
      creatorContacts,
    })
    .onConflictDoUpdate({
      target: organizations.slug,
      set: { name: profile.name, timezone: profile.timezone, creatorContacts },
    })
    .returning();
  if (!org) throw new Error("organization upsert returned no row");

  for (const domain of profile.domains) {
    await db
      .insert(domains)
      .values({
        organizationId: org.id,
        slug: domain.slug,
        name: domain.name,
        category: domain.category,
      })
      .onConflictDoUpdate({
        target: [domains.organizationId, domains.slug],
        // `?? null`, not the bare optional. Drizzle's `mapUpdateSet` strips
        // `undefined` keys from the SET clause, so an omitted `category`
        // wasn't "clear it" — it was "leave whatever is already there". A
        // declarative profile is supposed to converge: deleting `category`
        // from the file and re-seeding silently left the old value in the
        // database forever, with no way to clear it short of hand-editing.
        set: { name: domain.name, category: domain.category ?? null },
      });
  }

  for (const tier of profile.roleTiers) {
    await db
      .insert(roleTiers)
      .values({
        organizationId: org.id,
        slug: tier.slug,
        name: tier.name,
        capabilities: tier.capabilities,
      })
      .onConflictDoUpdate({
        target: [roleTiers.organizationId, roleTiers.slug],
        set: { name: tier.name, capabilities: tier.capabilities },
      });
  }

  for (const group of profile.groups ?? []) {
    let domainId: string | null = null;
    if (group.domainSlug) {
      const domainRow = await db.query.domains.findFirst({
        where: and(
          eq(domains.organizationId, org.id),
          eq(domains.slug, group.domainSlug),
        ),
      });
      if (!domainRow) {
        throw new Error(
          `group "${group.label}" references unknown domain slug "${group.domainSlug}" — add it to profile.domains first`,
        );
      }
      domainId = domainRow.id;
    }

    const audienceTiers = [...(group.audienceTiers ?? [])];
    await db
      .insert(chapterGroups)
      .values({
        organizationId: org.id,
        jid: group.jid,
        label: group.label,
        domainId,
        audienceTiers,
      })
      .onConflictDoUpdate({
        target: [chapterGroups.organizationId, chapterGroups.jid],
        set: { label: group.label, domainId, audienceTiers },
      });
  }

  return org;
}
