/**
 * Exercises the DB-facing half of reconciliation against a real Postgres —
 * upsert/transaction behaviour isn't meaningfully testable against a mock of
 * drizzle's internals (same reasoning as identity/sync.live.test.ts). Needs
 * `DATABASE_URL` pointed at a disposable test database — run manually via
 * `pnpm test:live`, never in the default `pnpm test` run.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  directoryProfiles,
  domains,
  organizations,
  roleGrants,
  roleTiers,
} from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import {
  applyPlan,
  loadDomainIdBySlug,
  loadExistingSyncGrants,
  loadRoleTierIdBySlug,
} from "./reconcile.js";
import type { ReconciliationPlan } from "./plan.js";

const config = loadConfig();
let handle: DbHandle;
let orgId: string;
let webThreeDomainId: string;
let designDomainId: string;
let domainLeadTierId: string;
let coreTierId: string;

const syncedJid = toJid("919876500011@s.whatsapp.net");
const manualJid = toJid("919876500012@s.whatsapp.net");
const revokedJid = toJid("919876500013@s.whatsapp.net");

function emptyPlan(): ReconciliationPlan {
  return {
    contactUpserts: [],
    profileUpserts: [],
    grantsToCreate: [],
    grantsToRevoke: [],
    flaggedRows: [],
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: "reconcile-live-test", name: "Reconcile Live Test" })
    .returning();
  if (!org) throw new Error("expected an inserted organization");
  orgId = org.id;

  const [webThree] = await handle.db
    .insert(domains)
    .values({ organizationId: orgId, slug: "web3", name: "Web3" })
    .returning();
  const [design] = await handle.db
    .insert(domains)
    .values({ organizationId: orgId, slug: "design", name: "Design" })
    .returning();
  if (!webThree || !design) throw new Error("expected inserted domains");
  webThreeDomainId = webThree.id;
  designDomainId = design.id;

  const [domainLead] = await handle.db
    .insert(roleTiers)
    .values({
      organizationId: orgId,
      slug: "domain_lead",
      name: "Domain Lead",
      capabilities: {},
    })
    .returning();
  const [core] = await handle.db
    .insert(roleTiers)
    .values({
      organizationId: orgId,
      slug: "core",
      name: "Core",
      capabilities: {},
    })
    .returning();
  if (!domainLead || !core) throw new Error("expected inserted role tiers");
  domainLeadTierId = domainLead.id;
  coreTierId = core.id;
});

afterAll(async () => {
  await handle.db.delete(organizations).where(eq(organizations.id, orgId)); // cascades domains/tiers/grants
  for (const jid of [syncedJid, manualJid, revokedJid]) {
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  }
  await handle.close();
});

describe("loadDomainIdBySlug / loadRoleTierIdBySlug (live)", () => {
  it("returns this organization's slugs mapped to their real ids", async () => {
    const domainMap = await loadDomainIdBySlug(handle.db, orgId);
    expect(domainMap.get("web3")).toBe(webThreeDomainId);
    expect(domainMap.get("design")).toBe(designDomainId);

    const tierMap = await loadRoleTierIdBySlug(handle.db, orgId);
    expect(tierMap.get("domain_lead")).toBe(domainLeadTierId);
    expect(tierMap.get("core")).toBe(coreTierId);
  });
});

describe("loadExistingSyncGrants (live)", () => {
  it("returns only active, directory_sync-sourced grants — never manual, never revoked", async () => {
    await handle.db
      .insert(contacts)
      .values([{ jid: syncedJid }, { jid: manualJid }, { jid: revokedJid }]);

    const [syncedGrant] = await handle.db
      .insert(roleGrants)
      .values({
        organizationId: orgId,
        contactJid: syncedJid,
        domainId: webThreeDomainId,
        roleTierId: domainLeadTierId,
        source: "directory_sync",
      })
      .returning();
    await handle.db.insert(roleGrants).values({
      organizationId: orgId,
      contactJid: manualJid,
      domainId: null,
      roleTierId: coreTierId,
      source: "manual",
    });
    await handle.db.insert(roleGrants).values({
      organizationId: orgId,
      contactJid: revokedJid,
      domainId: webThreeDomainId,
      roleTierId: domainLeadTierId,
      source: "directory_sync",
      revokedAt: new Date(),
    });

    const existing = await loadExistingSyncGrants(handle.db, orgId);
    const jids = existing.map((g) => g.contactJid);
    expect(jids).toContain(syncedJid);
    expect(jids).not.toContain(manualJid);
    expect(jids).not.toContain(revokedJid);
    expect(existing.find((g) => g.contactJid === syncedJid)?.id).toBe(
      syncedGrant?.id,
    );
  });
});

describe("applyPlan (live)", () => {
  it("creates a contact, a profile, and a grant from a fresh plan", async () => {
    const jid = toJid("919876500021@s.whatsapp.net");
    const plan: ReconciliationPlan = {
      ...emptyPlan(),
      contactUpserts: [{ jid, pushName: "Priya" }],
      profileUpserts: [
        {
          contactJid: jid,
          displayName: "Priya",
          bio: "Web3 person",
          socials: { instagram: "priya.codes" },
          domainId: webThreeDomainId,
          roleTierId: domainLeadTierId,
          domainRaw: "Web3",
          roleRaw: "Domain Lead",
          needsReview: false,
          reviewReason: null,
          rawSourceData: { Phone: "9876500021" },
        },
      ],
      grantsToCreate: [
        {
          contactJid: jid,
          domainId: webThreeDomainId,
          roleTierId: domainLeadTierId,
        },
      ],
    };

    const result = await applyPlan(
      handle.db,
      () => new Date(),
      orgId,
      plan,
      "google_sheets",
    );
    expect(result).toEqual({
      contactsUpserted: 1,
      profilesUpserted: 1,
      grantsCreated: 1,
      grantsRevoked: 0,
    });

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, jid),
    });
    expect(contact?.pushName).toBe("Priya");

    const profile = await handle.db.query.directoryProfiles.findFirst({
      where: eq(directoryProfiles.contactJid, jid),
    });
    expect(profile).toMatchObject({
      displayName: "Priya",
      sourceSystem: "google_sheets",
      needsReview: false,
    });

    const grant = await handle.db.query.roleGrants.findFirst({
      where: eq(roleGrants.contactJid, jid),
    });
    expect(grant).toMatchObject({
      domainId: webThreeDomainId,
      roleTierId: domainLeadTierId,
      source: "directory_sync",
    });

    // No FK cascade on contacts (deliberately — see schema.ts): delete
    // dependents first, or this violates role_grants/directory_profiles'
    // foreign keys.
    await handle.db.delete(roleGrants).where(eq(roleGrants.contactJid, jid));
    await handle.db
      .delete(directoryProfiles)
      .where(eq(directoryProfiles.contactJid, jid));
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  });

  it("tombstones a revoked grant — sets revokedAt, never deletes the row", async () => {
    const [grant] = await handle.db
      .insert(roleGrants)
      .values({
        organizationId: orgId,
        contactJid: syncedJid,
        domainId: designDomainId,
        roleTierId: coreTierId,
        source: "directory_sync",
      })
      .returning();
    const grantId = grant?.id;
    if (!grantId) throw new Error("expected an inserted grant");

    const plan: ReconciliationPlan = {
      ...emptyPlan(),
      grantsToRevoke: [
        {
          grantId,
          reason: "no longer represented in the current directory sync",
        },
      ],
    };
    const result = await applyPlan(
      handle.db,
      () => new Date(),
      orgId,
      plan,
      "google_sheets",
    );
    expect(result.grantsRevoked).toBe(1);

    const revoked = await handle.db.query.roleGrants.findFirst({
      where: eq(roleGrants.id, grantId),
    });
    expect(revoked).toBeDefined();
    expect(revoked?.revokedAt).not.toBeNull();
  });

  it("is idempotent — applying the same profile plan twice never errors and settles on the same values", async () => {
    const jid = toJid("919876500022@s.whatsapp.net");
    const plan: ReconciliationPlan = {
      ...emptyPlan(),
      contactUpserts: [{ jid, pushName: "Rahul" }],
      profileUpserts: [
        {
          contactJid: jid,
          displayName: "Rahul",
          bio: null,
          socials: {},
          domainId: null,
          roleTierId: null,
          domainRaw: "",
          roleRaw: "",
          needsReview: false,
          reviewReason: null,
          rawSourceData: {},
        },
      ],
    };

    await applyPlan(handle.db, () => new Date(), orgId, plan, "google_sheets");
    await applyPlan(handle.db, () => new Date(), orgId, plan, "google_sheets"); // re-run, same plan

    const profiles = await handle.db.query.directoryProfiles.findMany({
      where: eq(directoryProfiles.contactJid, jid),
    });
    expect(profiles).toHaveLength(1);

    // No FK cascade on contacts — delete the dependent profile first.
    await handle.db
      .delete(directoryProfiles)
      .where(eq(directoryProfiles.contactJid, jid));
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  });

  it("does nothing and does not error on a fully empty plan", async () => {
    const result = await applyPlan(
      handle.db,
      () => new Date(),
      orgId,
      emptyPlan(),
      "google_sheets",
    );
    expect(result).toEqual({
      contactsUpserted: 0,
      profilesUpserted: 0,
      grantsCreated: 0,
      grantsRevoked: 0,
    });
  });
});
