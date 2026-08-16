/**
 * A realistic mock cast for `scripts/mock-whatsapp.ts` — six people spanning
 * every real-life role shape this system distinguishes (ADR 0008), one
 * group, and the DB seeding to make it real: `contacts` +
 * `directory_profiles` + `role_grants` rows, the exact same tables a real
 * directory sync (ADR 0009) would populate. This is a **self-contained
 * fixture org** (`slug: "anya-mock"`), never `gdg.example.ts` — running the
 * mock environment must never collide with or mutate an organization
 * actually seeded for real use.
 *
 * The cast is deliberately chosen to cover every access-resolution path:
 *
 * | Person | Tier | Domain | Tests |
 * |---|---|---|---|
 * | Priya | top_lead | org-wide | full capabilities via a real grant; also the `creatorContacts` fixture — Anya may address her as "Creator" |
 * | Rahul | domain_lead | web3 | domain-scoped grant, one domain |
 * | Ananya | domain_lead | design | domain-scoped grant, a different domain |
 * | Vikram | core | web3 | a smaller domain-scoped grant |
 * | Sara | member | org-wide | baseline capabilities via an explicit grant (directory-sync-shaped) |
 * | Aditya | *(none)* | — | zero `role_grants` rows at all — recognised by group membership only, gets nothing in-group; **also** the organiser-DM-bypass test subject (point `ANYA_ORGANISER_DM_JID` at Aditya's JID to exercise `identity/access.ts`'s unconditional-trust path, which grants every capability regardless of Aditya's zero grants) |
 */
import { eq, and, isNull } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import {
  contacts,
  directoryProfiles,
  domains,
  roleGrants,
  roleTiers,
} from "../../db/schema.js";
import type { OrganizationProfile } from "../../identity/organization-profile.js";
import { seedOrganizationProfile } from "../../identity/seed-profile.js";
import { toJid } from "../jid.js";
import type { Jid } from "../types.js";
import type { MockContact, MockGroup } from "./index.js";

/** Priya's JID — declared once, shared by `MOCK_ORGANIZATION_PROFILE`'s
 * `creatorContacts` and her `MOCK_PEOPLE` entry below, so the two can never
 * silently drift apart. */
const PRIYA_JID = toJid("919999000010@s.whatsapp.net");

/** Declared once, ahead of `MOCK_ORGANIZATION_PROFILE`, so `groups` below and
 * `mockGroup()` further down can never silently drift apart either. */
const MOCK_GROUP_JID = toJid("999900000001@g.us");

/**
 * A **second** group, added 2026-08-12 so the mock can exercise the thing
 * plan 0001 Phase 2 actually fixed: a memory or message scoped to one group
 * must not surface in another (finding D1, scenarios S3/S4/S8). With a single
 * group that is untestable by construction — every group JID matches — so the
 * headline change of the phase had no end-to-end coverage at all.
 *
 * Domain-tagged to `design` while the first is org-wide, which also puts a
 * domain-scoped group on the walkable path rather than only in a live test.
 * Deliberately a *subset* of the cast (Priya, Rahul, Sara) so "member of A but
 * not B" is a state the mock can actually reach.
 */
const MOCK_GROUP_2_JID = toJid("999900000002@g.us");

export const MOCK_ORGANIZATION_PROFILE: OrganizationProfile = {
  slug: "anya-mock",
  name: "Anya Mock Testing Environment",
  timezone: "Asia/Kolkata",
  // Priya (top_lead) doubles as the "Creator" fixture — see the table above
  // and agents/product/persona.md's "Creator" concept.
  creatorContacts: [PRIYA_JID],
  // Org-wide (no domainSlug) — exercises ADR 0013's multi-group config path
  // end to end via `pnpm mock:whatsapp` even with just the one group; the
  // domain-scoped-group case is covered directly in
  // `handle-message.live.test.ts`'s "multi-group domain threading" test.
  groups: [
    { jid: MOCK_GROUP_JID, label: "GDG Example Chapter (mock)" },
    {
      jid: MOCK_GROUP_2_JID,
      label: "Design Guild (mock)",
      domainSlug: "design",
    },
  ],
  domains: [
    { slug: "web3", name: "Web3", category: "tech" },
    { slug: "design", name: "Design", category: "non-tech" },
  ],
  // `rank` (added 2026-08-16, code review on PR flatten-capabilities-and-rank
  // — see `organization-profile.ts`'s own `rank` doc comment for the
  // mechanism): none of these four tiers grant `manage_roles` today, so
  // nothing about the mock's current behavior changes — but without these
  // values, a `pnpm mock:whatsapp` session used to hand-verify chat-driven
  // role management (adding `manage_roles` to a tier here, the obvious way
  // to exercise `tools/roles/server.ts` end to end) would silently inherit
  // the exact "every tier rank=100, manage_roles inert" bug this same PR
  // fixed for the real `chapter.ts` profile.
  roleTiers: [
    {
      slug: "top_lead",
      name: "Top Lead",
      rank: 10,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
        publish_social: true,
        event_admin: true,
        memory_promote: true,
      },
    },
    {
      slug: "domain_lead",
      name: "Domain Lead",
      rank: 20,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        ask_insight_full: true,
        notion_write: true,
      },
    },
    {
      slug: "core",
      name: "Core Member",
      rank: 30,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
        notion_write: true,
      },
    },
    {
      slug: "member",
      name: "Member",
      rank: 40,
      capabilities: {
        ask_status: true,
        ask_own_memory: true,
        ask_insight_summary: true,
      },
    },
  ],
};

interface MockPerson {
  readonly jid: Jid;
  readonly pushName: string;
  readonly bio: string;
  readonly socials: Record<string, string>;
  /** `null` for Aditya — the zero-grant, organiser-DM-bypass test subject. */
  readonly grant: {
    readonly tierSlug: string;
    readonly domainSlug: string | null;
  } | null;
}

const MOCK_PEOPLE: readonly MockPerson[] = [
  {
    jid: PRIYA_JID,
    pushName: "Priya",
    bio: "Chapter top lead. Web3 background, makes the final call on cross-domain decisions.",
    socials: { linkedin: "priya-example" },
    grant: { tierSlug: "top_lead", domainSlug: null },
  },
  {
    jid: toJid("919999000011@s.whatsapp.net"),
    pushName: "Rahul",
    bio: "Web3 domain lead. Runs the Web3 track end to end.",
    socials: { twitter: "rahul_example" },
    grant: { tierSlug: "domain_lead", domainSlug: "web3" },
  },
  {
    jid: toJid("919999000012@s.whatsapp.net"),
    pushName: "Ananya",
    bio: "Design domain lead. Owns event visuals and the chapter's brand consistency.",
    socials: { instagram: "ananya.designs" },
    grant: { tierSlug: "domain_lead", domainSlug: "design" },
  },
  {
    jid: toJid("919999000013@s.whatsapp.net"),
    pushName: "Vikram",
    bio: "Core member on Web3. Helps Rahul with workshop content.",
    socials: {},
    grant: { tierSlug: "core", domainSlug: "web3" },
  },
  {
    jid: toJid("919999000014@s.whatsapp.net"),
    pushName: "Sara",
    bio: "General member. Attends events, occasionally volunteers.",
    socials: {},
    grant: { tierSlug: "member", domainSlug: null },
  },
  {
    jid: toJid("919999000015@s.whatsapp.net"),
    pushName: "Aditya",
    bio: "In the WhatsApp group, never synced into the directory — no role_grants row at all.",
    socials: {},
    grant: null,
  },
];

export function mockContacts(): readonly MockContact[] {
  return MOCK_PEOPLE.map((p) => ({ jid: p.jid, pushName: p.pushName }));
}

export function mockGroup(): MockGroup {
  return {
    jid: MOCK_GROUP_JID,
    name: "GDG Example Chapter (mock)",
    participants: MOCK_PEOPLE.map((p, i) => ({
      jid: p.jid,
      isAdmin: i === 0, // Priya, the top lead
    })),
  };
}

/**
 * The second group, with only part of the cast — Priya, Rahul and Sara. The
 * exclusions are the point: Ananya, Vikram and Aditya are in the main group
 * and not this one, which is the only way to test that a fact stated here
 * stays here (S3), and that a non-member is refused (S4).
 */
export function mockGroup2(): MockGroup {
  const members = new Set([
    MOCK_PEOPLE[0]?.jid,
    MOCK_PEOPLE[1]?.jid,
    MOCK_PEOPLE[4]?.jid,
  ]);
  return {
    jid: MOCK_GROUP_2_JID,
    name: "Design Guild (mock)",
    participants: MOCK_PEOPLE.filter((p) => members.has(p.jid)).map((p, i) => ({
      jid: p.jid,
      isAdmin: i === 0,
    })),
  };
}

export function mockGroups(): readonly MockGroup[] {
  return [mockGroup(), mockGroup2()];
}

export { MOCK_GROUP_JID, MOCK_GROUP_2_JID };

const SOURCE_SYSTEM = "mock_fixture";

/**
 * Seeds the organization/domains/tiers (`seedOrganizationProfile`, shared
 * with `scripts/seed-organization.ts`) plus `contacts`/`directory_profiles`/
 * `role_grants` for the cast above. Safe to re-run: contacts and profiles
 * are upserted by natural key; a grant is only inserted if an equivalent
 * active one doesn't already exist (ADR 0008's own application-level
 * uniqueness check, applied here the same way `directory/reconcile.ts`
 * does for a real sync).
 */
export async function seedMockEnvironment(db: Db): Promise<{
  organizationId: string;
}> {
  // `removedGroups` is intentionally ignored: the mock org's group list is a
  // constant in this file, so there is never a stale row to report to anyone.
  const { organization: org } = await seedOrganizationProfile(
    db,
    MOCK_ORGANIZATION_PROFILE,
  );

  const domainRows = await db
    .select({ id: domains.id, slug: domains.slug })
    .from(domains)
    .where(eq(domains.organizationId, org.id));
  const domainIdBySlug = new Map(domainRows.map((d) => [d.slug, d.id]));

  const tierRows = await db
    .select({ id: roleTiers.id, slug: roleTiers.slug })
    .from(roleTiers)
    .where(eq(roleTiers.organizationId, org.id));
  const tierIdBySlug = new Map(tierRows.map((t) => [t.slug, t.id]));

  for (const person of MOCK_PEOPLE) {
    await db
      .insert(contacts)
      .values({ jid: person.jid, pushName: person.pushName })
      .onConflictDoUpdate({
        target: contacts.jid,
        set: { pushName: person.pushName },
      });

    await db
      .insert(directoryProfiles)
      .values({
        organizationId: org.id,
        contactJid: person.jid,
        displayName: person.pushName,
        bio: person.bio,
        socials: person.socials,
        sourceSystem: SOURCE_SYSTEM,
      })
      .onConflictDoUpdate({
        target: [
          directoryProfiles.organizationId,
          directoryProfiles.contactJid,
        ],
        set: {
          displayName: person.pushName,
          bio: person.bio,
          socials: person.socials,
        },
      });

    if (person.grant === null) continue; // Aditya — deliberately zero grants

    const domainId = person.grant.domainSlug
      ? (domainIdBySlug.get(person.grant.domainSlug) ?? null)
      : null;
    const roleTierId = tierIdBySlug.get(person.grant.tierSlug);
    if (!roleTierId) {
      throw new Error(
        `mock fixture references unknown tier slug '${person.grant.tierSlug}'`,
      );
    }

    const domainCondition = domainId
      ? eq(roleGrants.domainId, domainId)
      : isNull(roleGrants.domainId);
    const existing = await db.query.roleGrants.findFirst({
      where: and(
        eq(roleGrants.organizationId, org.id),
        eq(roleGrants.contactJid, person.jid),
        eq(roleGrants.roleTierId, roleTierId),
        domainCondition,
        isNull(roleGrants.revokedAt),
      ),
    });
    if (existing) continue;

    await db.insert(roleGrants).values({
      organizationId: org.id,
      contactJid: person.jid,
      domainId,
      roleTierId,
      source: "manual",
      reason: "mock fixture seed",
    });
  }

  return { organizationId: org.id };
}
