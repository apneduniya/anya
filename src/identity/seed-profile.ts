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
import type { Db } from "../db/index.js";
import { domains, organizations, roleTiers } from "../db/schema.js";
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
        set: { name: domain.name, category: domain.category },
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

  return org;
}
