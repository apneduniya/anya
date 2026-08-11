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
 * not part of the static profile. `scripts/mock-whatsapp.ts` is the one
 * exception, and deliberately its own thing: a disposable local fixture
 * environment, not this script's job.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import type { OrganizationProfile } from "../src/identity/organization-profile.js";
import { seedOrganizationProfile } from "../src/identity/seed-profile.js";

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
    await seedOrganizationProfile(db, profile);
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
