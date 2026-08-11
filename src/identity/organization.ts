/**
 * Loads the deployment's own organization row. Under the self-deploy-per-org
 * model (ADR 0008), a database normally holds exactly one — this is what
 * makes finding it without being told a slug work in the common case.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { organizations } from "../db/schema.js";
import { ConfigError } from "../lib/errors.js";

export interface Organization {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly timezone: string;
  readonly creatorContacts: readonly string[];
}

/**
 * Returns `null` if no organization has been seeded yet (`pnpm seed:org`
 * hasn't run) — a fresh, not-yet-configured deployment, not an error.
 * Throws a `ConfigError` if more than one organization row exists and
 * `organizationSlug` wasn't given to disambiguate — a genuine misconfiguration.
 */
export async function getOrganization(
  db: Db,
  organizationSlug?: string,
): Promise<Organization | null> {
  if (organizationSlug) {
    const org = await db.query.organizations.findFirst({
      where: eq(organizations.slug, organizationSlug),
    });
    if (!org) {
      throw new ConfigError(
        `no organization found with slug "${organizationSlug}"`,
        {
          organizationSlug,
        },
      );
    }
    return org;
  }

  const all = await db.query.organizations.findMany();
  if (all.length === 0) return null;
  if (all.length > 1) {
    throw new ConfigError(
      "more than one organization exists — set ORGANIZATION_SLUG to disambiguate",
      { count: all.length },
    );
  }
  return all[0] ?? null;
}
