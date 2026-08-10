#!/usr/bin/env node
/**
 * Loads an `OrganizationProfile` into the database — the one-time (and
 * re-run-safe) step that turns a profile file into `organizations`,
 * `domains`, and `role_tiers` rows.
 *
 * Usage: `pnpm seed:org src/identity/organizations/gdg.example.ts`
 *
 * Idempotent: every table is upserted by its natural key (organization slug;
 * domain/tier slug scoped to that organization), so editing a profile — add
 * a domain, tweak a tier's capabilities — and re-running is the intended
 * workflow, not a one-shot script.
 *
 * Does NOT seed `role_grants` — who holds which tier is managed data
 * (`identity/sync.ts`'s admin promotion, or a future manual-grant command),
 * not part of the static profile.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { domains, organizations, roleTiers } from "../src/db/schema.js";
import type { OrganizationProfile } from "../src/identity/organization-profile.js";

async function main(): Promise<void> {
  const profilePath = process.argv[2];
  if (!profilePath) {
    process.stderr.write("usage: pnpm seed:org <path-to-profile.ts>\n");
    process.exitCode = 1;
    return;
  }

  const imported: unknown = await import(
    pathToFileURL(resolve(profilePath)).href
  );
  const profile = (imported as { default?: OrganizationProfile }).default;
  if (!profile) {
    throw new Error(
      `${profilePath} has no default export — see organization-profile.ts`,
    );
  }

  const config = loadConfig();
  const { db, close } = connect(config.databaseUrl);

  try {
    const [org] = await db
      .insert(organizations)
      .values({
        slug: profile.slug,
        name: profile.name,
        timezone: profile.timezone,
      })
      .onConflictDoUpdate({
        target: organizations.slug,
        set: { name: profile.name, timezone: profile.timezone },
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

    process.stdout.write(
      `seeded organization "${profile.slug}": ${profile.domains.length} domain(s), ${profile.roleTiers.length} tier(s)\n`,
    );
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
