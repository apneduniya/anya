/**
 * Loads the deployment's own organization row. Under the self-deploy-per-org
 * model (ADR 0008), a database normally holds exactly one — this is what
 * makes finding it without being told a slug work in the common case.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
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
 * `jsonb().$type<string[]>()` is a compile-time assertion only — drizzle
 * hands back whatever the column actually holds. This function is where that
 * assertion got laundered into the app-level `Organization` interface, so a
 * malformed `creator_contacts` (hand-edited, restored from an older shape,
 * written by a future migration) surfaced far away and unhelpfully: the one
 * consumer does `creatorContacts.includes(senderJid)`, which throws a
 * TypeError mid-turn on an object, and — worse — silently *substring*-matches
 * on a bare string, which could hand the "Creator" honorific to the wrong
 * person. Parsing here keeps the failure at the boundary and readable, the
 * same discipline this repo applies to every other external input; a database
 * row is external input too.
 */
const creatorContactsSchema = z.array(z.string());

function toOrganization(row: {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  creatorContacts: unknown;
}): Organization {
  const parsed = creatorContactsSchema.safeParse(row.creatorContacts);
  if (!parsed.success) {
    throw new ConfigError(
      `organization "${row.slug}" has a malformed creator_contacts column — expected an array of contact JIDs`,
      { organizationSlug: row.slug },
    );
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    timezone: row.timezone,
    creatorContacts: parsed.data,
  };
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
    return toOrganization(org);
  }

  const all = await db.query.organizations.findMany();
  if (all.length === 0) return null;
  if (all.length > 1) {
    throw new ConfigError(
      "more than one organization exists — set ORGANIZATION_SLUG to disambiguate",
      { count: all.length },
    );
  }
  const only = all[0];
  return only ? toOrganization(only) : null;
}
