#!/usr/bin/env node
/**
 * Loads an `OrganizationProfile` into the database — the one-time (and
 * re-run-safe) step that turns a profile file into `organizations`,
 * `domains`, and `role_tiers` rows.
 *
 * Usage: `pnpm seed:org src/identity/organizations/gdg.example.ts`
 *
 * Idempotent: every table is upserted by its natural key (organization slug;
 * domain/tier slug and group JID scoped to that organization), so editing a
 * profile — add a domain, tweak a tier's capabilities — and re-running is the
 * intended workflow, not a one-shot script.
 *
 * **Removing a group from `profile.groups` deletes its `chapter_groups` row.**
 * That is the one destructive thing this script does, and it is the point:
 * the profile is meant to be the complete answer to "which groups is Anya
 * live in", so an entry deleted here actually takes her out of that group
 * instead of leaving an orphaned row she keeps answering in. Removals are
 * printed below. Domains and tiers deliberately do *not* work this way —
 * see `identity/seed-profile.ts`'s doc comment for why.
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
    const { removedGroups, duplicateRanks } = await seedOrganizationProfile(
      db,
      profile,
    );
    const groupCount = profile.groups?.length ?? 0;
    process.stdout.write(
      `seeded organization "${profile.slug}": ${profile.domains.length} domain(s), ${profile.roleTiers.length} tier(s), ${groupCount} group(s)\n`,
    );
    // Named individually, not just counted: this is the one irreversible thing
    // the script does, and "removed 1 group" without saying which is exactly
    // the kind of output an operator scrolls past.
    for (const group of removedGroups) {
      process.stdout.write(
        `  removed group "${group.label}" (${group.jid}) — no longer in the profile; Anya will stop responding there after a restart\n`,
      );
    }
    // Informational, not a failure — shared ranks are a valid, deliberate
    // design (organization-profile.ts's own doc comment), but silent enough
    // that a copy-paste accident deserves a visible note.
    for (const dup of duplicateRanks) {
      process.stdout.write(
        `  note: tiers ${dup.tierSlugs.map((s) => `"${s}"`).join(", ")} share rank ${dup.rank} — neither can assign the other via chat (fine if intentional for equal-standing tiers)\n`,
      );
    }
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
