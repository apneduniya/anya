/**
 * Exercises `seedOrganizationProfile`'s group reconciliation against a real
 * Postgres — the whole behaviour under test is what a `DELETE ... WHERE jid
 * NOT IN (...)` does to rows that already exist, which a mock of drizzle's
 * query builder would assert nothing about. Needs `DATABASE_URL`; run via
 * `pnpm test:live`, never in the default `pnpm test` run.
 *
 * The defect this pins: `chapter_groups` rows used to be upsert-only, so
 * removing a group from a profile and re-seeding left the old row behind —
 * and `identity/groups.ts` loads every row it finds, so Anya kept answering
 * in a group the profile no longer mentioned.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  chapterGroups,
  domains,
  organizations,
  roleTiers,
} from "../db/schema.js";
import { ConfigError } from "../lib/errors.js";
import { getChapterGroups } from "./groups.js";
import type { OrganizationProfile } from "./organization-profile.js";
import { seedOrganizationProfile } from "./seed-profile.js";

const config = loadConfig();
const handle: DbHandle = connect(config.databaseUrl);

const SLUG = "seed-profile-live-test";
const LEADERSHIP_JID = "999911110001@g.us";
const WEB3_JID = "999911110002@g.us";
const MEMBERS_JID = "999911110003@g.us";

/** Every field the reconciliation could plausibly interact with, held fixed
 * across the variants below so a difference in outcome can only come from
 * `groups`. */
function profile(groups: OrganizationProfile["groups"]): OrganizationProfile {
  return {
    slug: SLUG,
    name: "Seed Profile Live Test",
    timezone: "Asia/Kolkata",
    domains: [
      { slug: "web3", name: "Web3", category: "tech" },
      { slug: "design", name: "Design", category: "non-tech" },
    ],
    roleTiers: [
      {
        slug: "top_lead",
        name: "Top Lead",
        capabilities: { manage_roles: true },
      },
    ],
    ...(groups === undefined ? {} : { groups }),
  };
}

const BOTH_GROUPS: OrganizationProfile["groups"] = [
  { jid: LEADERSHIP_JID, label: "Leadership", audienceTiers: ["top_lead"] },
  { jid: WEB3_JID, label: "Web3", domainSlug: "web3" },
];

async function storedJids(organizationId: string): Promise<string[]> {
  const rows = await handle.db
    .select({ jid: chapterGroups.jid })
    .from(chapterGroups)
    .where(eq(chapterGroups.organizationId, organizationId));
  return rows.map((r) => r.jid).sort();
}

async function storedRow(jid: string) {
  return handle.db.query.chapterGroups.findFirst({
    where: and(
      eq(chapterGroups.organizationId, orgId),
      eq(chapterGroups.jid, jid),
    ),
  });
}

async function domainIdFor(slug: string): Promise<string> {
  const row = await handle.db.query.domains.findFirst({
    where: and(eq(domains.organizationId, orgId), eq(domains.slug, slug)),
  });
  if (!row) throw new Error(`expected domain "${slug}" to be seeded`);
  return row.id;
}

/** Each test starts from the same two-group baseline, freshly created — the
 * organization row is dropped between tests so no test can inherit another's
 * `chapter_groups` state, which is precisely the failure mode under test. */
let orgId: string;
beforeEach(async () => {
  await handle.db.delete(organizations).where(eq(organizations.slug, SLUG)); // cascades chapter_groups
  const { organization } = await seedOrganizationProfile(
    handle.db,
    profile(BOTH_GROUPS),
  );
  orgId = organization.id;
  expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
});

afterAll(async () => {
  await handle.db.delete(organizations).where(eq(organizations.slug, SLUG));
  await handle.close();
});

describe("seedOrganizationProfile group reconciliation (live)", () => {
  it("deletes a group dropped from the profile, and reports it", async () => {
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile([{ jid: LEADERSHIP_JID, label: "Leadership" }]),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID]);
    expect(removedGroups).toEqual([{ jid: WEB3_JID, label: "Web3" }]);
  });

  it("stops the removed group reaching the runtime gate", async () => {
    await seedOrganizationProfile(
      handle.db,
      profile([{ jid: LEADERSHIP_JID, label: "Leadership" }]),
    );

    // The actual consequence, not just the row count: `getChapterGroups` is
    // what `src/index.ts` loads into `configuredGroups`, and a JID absent
    // from that map is a chat `handle-message.ts` returns silently on.
    const groups = await getChapterGroups(handle.db, orgId);
    expect(groups.has(WEB3_JID)).toBe(false);
    expect(groups.has(LEADERSHIP_JID)).toBe(true);
  });

  it("treats a changed JID as a move, not a duplicate", async () => {
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile([
        { jid: LEADERSHIP_JID, label: "Leadership" },
        { jid: MEMBERS_JID, label: "Web3", domainSlug: "web3" },
      ]),
    );

    expect(await storedJids(orgId)).toEqual(
      [LEADERSHIP_JID, MEMBERS_JID].sort(),
    );
    expect(removedGroups.map((g) => g.jid)).toEqual([WEB3_JID]);
  });

  it("leaves every group alone when the profile omits `groups` entirely", async () => {
    // The trap a naive delete-what's-missing walks into: a profile written
    // before ADR 0013 has no `groups` key, and must not be read as "remove
    // them all".
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile(undefined),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
    expect(removedGroups).toEqual([]);
  });

  it("removes every group on an explicit empty list", async () => {
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile([]),
    );

    expect(await storedJids(orgId)).toEqual([]);
    expect(removedGroups).toHaveLength(2);
  });

  it("keeps an unchanged profile a no-op", async () => {
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile(BOTH_GROUPS),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
    expect(removedGroups).toEqual([]);
  });

  it("restores a group after an explicit clear, so `[]` is not a one-way door", async () => {
    await seedOrganizationProfile(handle.db, profile([]));
    expect(await storedJids(orgId)).toEqual([]);

    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile(BOTH_GROUPS),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
    expect(removedGroups).toEqual([]);
  });

  it("collapses a duplicate JID in one profile into a single row", async () => {
    // A copy-paste slip in the profile file. The last entry wins (that is what
    // the upsert does), and — the part that matters — the survivor must not
    // then be deleted by its own reconciliation for not being "missing".
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile([
        { jid: LEADERSHIP_JID, label: "Leadership" },
        { jid: LEADERSHIP_JID, label: "Leadership (renamed)" },
      ]),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID]);
    expect((await storedRow(LEADERSHIP_JID))?.label).toBe(
      "Leadership (renamed)",
    );
    expect(removedGroups.map((g) => g.jid)).toEqual([WEB3_JID]);
  });

  it("normalises a padded JID instead of storing a second row for it", async () => {
    // The realistic way to get a JID is to paste it out of a log, which is
    // exactly how a trailing space or newline arrives. Un-normalised, this
    // would insert a *second* row next to the tidy one and delete neither —
    // reintroducing the stale-row bug through the back door.
    const { removedGroups } = await seedOrganizationProfile(
      handle.db,
      profile([
        { jid: `  ${LEADERSHIP_JID}\n`, label: "Leadership" },
        { jid: WEB3_JID, label: "Web3", domainSlug: "web3" },
      ]),
    );

    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
    expect(removedGroups).toEqual([]);
  });

  it("refuses a malformed JID without writing or deleting anything", async () => {
    await expect(
      seedOrganizationProfile(
        handle.db,
        profile([{ jid: "not-a-jid", label: "Typo Group" }]),
      ),
    ).rejects.toThrow(/unusable JID/);

    // Both originals survive: the throw happens before the delete, so a bad
    // profile is a no-op, never a partial teardown.
    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
  });

  it("rolls back the upserts too when a later group fails validation", async () => {
    // Atomicity, not just ordering. Without one transaction around the whole
    // seed, the valid group ahead of the bad one would already have committed
    // its own row — leaving a half-applied profile behind a `fatal:` message,
    // i.e. the operator believing nothing changed while routing had.
    await expect(
      seedOrganizationProfile(
        handle.db,
        profile([
          { jid: LEADERSHIP_JID, label: "Leadership" },
          { jid: MEMBERS_JID, label: "Members (new, valid)" },
          { jid: WEB3_JID, label: "Ghost", domainSlug: "no-such-domain" },
        ]),
      ),
    ).rejects.toThrow(/unknown domain slug/);

    expect(await storedRow(MEMBERS_JID)).toBeUndefined();
    expect(await storedJids(orgId)).toEqual([LEADERSHIP_JID, WEB3_JID].sort());
  });

  it("refuses an unknown domain slug without deleting anything", async () => {
    await expect(
      seedOrganizationProfile(
        handle.db,
        profile([
          { jid: LEADERSHIP_JID, label: "Leadership" },
          { jid: MEMBERS_JID, label: "Ghost", domainSlug: "no-such-domain" },
        ]),
      ),
    ).rejects.toThrow(/unknown domain slug/);

    // Web3 was absent from that profile and would have been removed had the
    // seed reached the delete — the irreversible step must stay behind every
    // validation failure.
    expect(await storedJids(orgId)).toContain(WEB3_JID);
  });

  it("re-scopes a group to a different domain in place", async () => {
    const web3Id = await domainIdFor("web3");
    const designId = await domainIdFor("design");
    expect((await storedRow(WEB3_JID))?.domainId).toBe(web3Id);

    await seedOrganizationProfile(
      handle.db,
      profile([
        { jid: LEADERSHIP_JID, label: "Leadership" },
        { jid: WEB3_JID, label: "Design Team", domainSlug: "design" },
      ]),
    );

    const row = await storedRow(WEB3_JID);
    expect(row?.domainId).toBe(designId);
    expect(row?.label).toBe("Design Team");
  });

  it("clears a domain scope and audience tiers when the profile drops them", async () => {
    // Same class as the `category ?? null` fix one level up: dropping a field
    // from a declarative profile has to mean "clear it", not "keep whatever
    // was there".
    expect((await storedRow(LEADERSHIP_JID))?.audienceTiers).toEqual([
      "top_lead",
    ]);

    await seedOrganizationProfile(
      handle.db,
      profile([
        { jid: LEADERSHIP_JID, label: "Leadership" },
        { jid: WEB3_JID, label: "Web3" },
      ]),
    );

    expect((await storedRow(LEADERSHIP_JID))?.audienceTiers).toEqual([]);
    expect((await storedRow(WEB3_JID))?.domainId).toBeNull();
  });

  it("does not touch another organization's groups", async () => {
    const otherSlug = `${SLUG}-neighbour`;
    await handle.db
      .delete(organizations)
      .where(eq(organizations.slug, otherSlug));
    try {
      const { organization: other } = await seedOrganizationProfile(handle.db, {
        ...profile(BOTH_GROUPS),
        slug: otherSlug,
        name: "Neighbour Org",
      });

      await seedOrganizationProfile(handle.db, profile([]));

      expect(await storedJids(orgId)).toEqual([]);
      expect(await storedJids(other.id)).toEqual(
        [LEADERSHIP_JID, WEB3_JID].sort(),
      );
    } finally {
      await handle.db
        .delete(organizations)
        .where(eq(organizations.slug, otherSlug));
    }
  });
});

/**
 * `RoleTierProfile.rank` (added 2026-08-16, same day as the `chapter.ts`
 * operator decision to flatten capabilities across every tier) — a real
 * gap it closed: nothing in this file's insert/update ever touched
 * `role_tiers.rank` before, so every real profile got the schema's own
 * default (100) regardless of tier, which makes `manage_roles` structurally
 * inert (no tier ever ranks below another). Live rather than a mocked unit
 * test for the same reason the rest of this file is — the actual DB
 * default and an `onConflictDoUpdate` round trip are exactly what a mock of
 * drizzle's query builder wouldn't exercise honestly.
 *
 * Note (code review, 2026-08-16): the `beforeEach` below only resets
 * `RANK_SLUG`'s own organization. The file-root `beforeEach`/`afterAll`
 * above (for the unrelated group-reconciliation `SLUG` organization) still
 * run around every test in this file too, since they're declared outside
 * any `describe` block — harmless here (none of these tests read that
 * state), but a real, unavoidable extra DB round-trip per test given
 * vitest's hook scoping. Not fixed here: doing so would mean refactoring
 * the group-reconciliation block above to use its own local hooks instead
 * of file-root ones, which is pre-existing structure outside this change.
 */
describe("seedOrganizationProfile rank (live)", () => {
  const RANK_SLUG = "seed-profile-rank-live-test";

  beforeEach(async () => {
    await handle.db
      .delete(organizations)
      .where(eq(organizations.slug, RANK_SLUG));
  });

  afterAll(async () => {
    await handle.db
      .delete(organizations)
      .where(eq(organizations.slug, RANK_SLUG));
  });

  function rankProfile(rank?: number): OrganizationProfile {
    return {
      slug: RANK_SLUG,
      name: "Seed Profile Rank Live Test",
      timezone: "Asia/Kolkata",
      domains: [],
      roleTiers: [
        {
          slug: "top_lead",
          name: "Top Lead",
          capabilities: { manage_roles: true },
          ...(rank === undefined ? {} : { rank }),
        },
      ],
    };
  }

  async function storedRank(organizationId: string): Promise<number> {
    const row = await handle.db.query.roleTiers.findFirst({
      where: and(
        eq(roleTiers.organizationId, organizationId),
        eq(roleTiers.slug, "top_lead"),
      ),
    });
    if (!row) throw new Error('expected "top_lead" to be seeded');
    return row.rank;
  }

  it("defaults to the schema's own rank (100) when a profile omits it", async () => {
    const { organization } = await seedOrganizationProfile(
      handle.db,
      rankProfile(undefined),
    );
    expect(await storedRank(organization.id)).toBe(100);
  });

  it("applies an explicit rank on first insert", async () => {
    const { organization } = await seedOrganizationProfile(
      handle.db,
      rankProfile(10),
    );
    expect(await storedRank(organization.id)).toBe(10);
  });

  it("persists rank 0 — the documented most-senior value, and the one a falsy/truthy check (instead of `!== undefined`) would mishandle", async () => {
    const { organization } = await seedOrganizationProfile(
      handle.db,
      rankProfile(0),
    );
    expect(await storedRank(organization.id)).toBe(0);
  });

  it("updates rank on a re-seed, unlike capabilities' additive-only reasoning elsewhere in this file — rank is a plain overwritable field", async () => {
    const { organization } = await seedOrganizationProfile(
      handle.db,
      rankProfile(10),
    );
    await seedOrganizationProfile(handle.db, {
      ...rankProfile(25),
      slug: RANK_SLUG,
    });
    expect(await storedRank(organization.id)).toBe(25);
  });

  it("leaves a tier's stored rank untouched when a later re-seed omits it, rather than resetting to the schema default", async () => {
    const { organization } = await seedOrganizationProfile(
      handle.db,
      rankProfile(10),
    );
    expect(await storedRank(organization.id)).toBe(10);

    // Re-seed with `rank` omitted entirely — the same shape as editing
    // chapter.ts to drop a tier's `rank:` line and re-running `pnpm
    // seed:org`. `organization-profile.ts`'s own doc comment says this
    // leaves the stored value alone rather than resetting to 100; this is
    // the one live check of that specific claim (previously untested).
    await seedOrganizationProfile(handle.db, {
      ...rankProfile(undefined),
      slug: RANK_SLUG,
    });
    expect(await storedRank(organization.id)).toBe(10);
  });

  /**
   * Confirms the fail-*before*-transaction property is real, not just "it
   * throws in isolation" (already covered by `organization-profile.test.ts`'s
   * fast unit tests) — a malformed rank must never even create the
   * organization row, since `assertValidRoleTierRanks` runs before
   * `db.transaction(...)` opens at all.
   */
  it("rejects an invalid rank before writing anything at all — no organization row gets created", async () => {
    await expect(
      seedOrganizationProfile(handle.db, rankProfile(10.5)),
    ).rejects.toThrow(ConfigError);

    const row = await handle.db.query.organizations.findFirst({
      where: eq(organizations.slug, RANK_SLUG),
    });
    expect(row).toBeUndefined();
  });

  /**
   * A shared rank across tiers is a valid, deliberate design
   * (`organization-profile.ts`'s own doc comment — "sibling tiers of equal
   * standing"), so this must succeed, not throw — and the caller needs to
   * actually see the tie via `SeedResult.duplicateRanks`, not have it
   * swallowed.
   */
  it("succeeds on a duplicate rank across tiers, reporting the tie via duplicateRanks rather than blocking it", async () => {
    const { organization, duplicateRanks } = await seedOrganizationProfile(
      handle.db,
      {
        slug: RANK_SLUG,
        name: "Seed Profile Rank Live Test",
        timezone: "Asia/Kolkata",
        domains: [],
        roleTiers: [
          { slug: "top_lead", name: "Top Lead", capabilities: {}, rank: 10 },
          {
            slug: "domain_lead",
            name: "Domain Lead",
            capabilities: {},
            rank: 20,
          },
          { slug: "core", name: "Core Member", capabilities: {}, rank: 20 },
        ],
      },
    );
    expect(organization.slug).toBe(RANK_SLUG);
    expect(duplicateRanks).toEqual([
      { rank: 20, tierSlugs: ["domain_lead", "core"] },
    ]);
  });
});
