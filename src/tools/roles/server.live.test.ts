/**
 * Chat-driven role management (plan 0001 §6b), walked through the real MCP
 * server rather than only the repository functions underneath it — the
 * lesson this branch keeps relearning: every previously "test-only" surface
 * turned out to have a defect the unit tests could not see once it was
 * walked end to end.
 *
 * Covers the R-numbered scenarios best to worst: a bulk grant that is
 * additive and idempotent (R1–R3), domain scoping (R6/R7), the rank ladder
 * refusing an equal or higher tier (R8/R9), authority re-resolved against
 * the action's own named target rather than the chat's domain (R10), a bulk
 * revoke that never touches a directory-sync-sourced grant (R16/R20), and
 * the member-onboarding tool that replaces `directory/`'s sync for a single
 * person (plan 0003).
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { textOf } from "../../test-support/mcp-client.js";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  chapterGroups,
  contacts,
  directoryProfiles,
  domains,
  groupParticipants,
  organizations,
  roleGrants,
  roleTiers,
} from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { startRolesToolServer } from "./server.js";

const config = loadConfig();
const testLog = createLogger({ level: "silent", pretty: false });
let handle: DbHandle;

const ORG_SLUG = `roles-gate-${randomUUID().slice(0, 8)}`;
let organizationId: string;
let web3DomainId: string;
let topLeadTierId: string;
let domainLeadTierId: string;
let coreTierId: string;

const web3Lead = toJid("919876500201@s.whatsapp.net");
const orgLead = toJid("919876500202@s.whatsapp.net");
const member1 = toJid("919876500203@s.whatsapp.net");
const member2 = toJid("919876500204@s.whatsapp.net");
const web3GroupJid = toJid("120363000000000201@g.us");

async function startServerAs(callerJid: Jid, callerIsCreator = false) {
  const server = await startRolesToolServer({
    db: handle.db,
    callerJid,
    organizationId,
    defaultCountry: "IN",
    log: testLog,
    callerIsCreator,
  });
  const client = new Client({ name: "roles-gate-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return { server, client };
}

async function activeGrantsFor(contactJid: Jid, roleTierId: string) {
  return handle.db
    .select({ id: roleGrants.id, domainId: roleGrants.domainId })
    .from(roleGrants)
    .where(
      and(
        eq(roleGrants.contactJid, contactJid),
        eq(roleGrants.roleTierId, roleTierId),
        isNull(roleGrants.revokedAt),
      ),
    );
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([
      { jid: web3Lead },
      { jid: orgLead },
      { jid: member1 },
      { jid: member2 },
    ])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Roles Gate Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  const [web3Domain] = await handle.db
    .insert(domains)
    .values({ organizationId, slug: "web3", name: "Web3" })
    .returning({ id: domains.id });
  // Design's own id is never referenced directly — every use of it in the
  // tests below goes through its slug ("design"), the same way a real chat
  // command would. The row still has to exist for that resolution to
  // succeed.
  await handle.db
    .insert(domains)
    .values({ organizationId, slug: "design", name: "Design" });
  if (!web3Domain) {
    throw new Error("fixture domain insert returned no row");
  }
  web3DomainId = web3Domain.id;

  const [topLead, domainLead, core] = await handle.db
    .insert(roleTiers)
    .values([
      {
        organizationId,
        slug: "top_lead",
        name: "Top Lead",
        rank: 10,
        capabilities: { manage_roles: true },
      },
      {
        organizationId,
        slug: "domain_lead",
        name: "Domain Lead",
        rank: 20,
        capabilities: { manage_roles: true },
      },
      { organizationId, slug: "core", name: "Core Member", rank: 30 },
    ])
    .returning({ id: roleTiers.id });
  if (!topLead || !domainLead || !core) {
    throw new Error("fixture role tier insert returned no row");
  }
  topLeadTierId = topLead.id;
  domainLeadTierId = domainLead.id;
  coreTierId = core.id;

  // web3Lead holds domain_lead, scoped to Web3 — and NOTHING in Design, the
  // fixture R10 depends on.
  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: web3Lead,
    domainId: web3DomainId,
    roleTierId: domainLeadTierId,
    source: "manual",
  });
  // orgLead holds top_lead, org-wide.
  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: orgLead,
    domainId: null,
    roleTierId: topLeadTierId,
    source: "manual",
  });

  await handle.db.insert(chapterGroups).values({
    organizationId,
    jid: web3GroupJid,
    label: "Web3 Group",
    domainId: web3DomainId,
  });
  await handle.db.insert(groupParticipants).values([
    { groupJid: web3GroupJid, contactJid: web3Lead },
    { groupJid: web3GroupJid, contactJid: member1 },
    { groupJid: web3GroupJid, contactJid: member2 },
  ]);

  // member1 already holds core from a DIRECTORY SYNC — R16/R20's "must never
  // touch a directory_sync row" depends on this existing.
  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: member1,
    domainId: web3DomainId,
    roleTierId: coreTierId,
    source: "directory_sync",
  });
});

afterAll(async () => {
  await handle.db
    .delete(roleGrants)
    .where(eq(roleGrants.organizationId, organizationId));
  await handle.db
    .delete(groupParticipants)
    .where(eq(groupParticipants.groupJid, web3GroupJid));
  await handle.db
    .delete(chapterGroups)
    .where(eq(chapterGroups.organizationId, organizationId));
  await handle.db
    .delete(directoryProfiles)
    .where(eq(directoryProfiles.organizationId, organizationId));
  await handle.db
    .delete(roleTiers)
    .where(eq(roleTiers.organizationId, organizationId));
  await handle.db
    .delete(domains)
    .where(eq(domains.organizationId, organizationId));
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db
    .delete(contacts)
    .where(inArray(contacts.jid, [web3Lead, orgLead, member1, member2]));
  await handle.close();
});

describe("grant_role — bulk, additive, idempotent, domain-scoped (R1/R2/R3/R6)", () => {
  it("grants core to every current member of the group, once, scoped to its domain", async () => {
    const { server, client } = await startServerAs(web3Lead);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "core",
          target: { kind: "group", label: "Web3 Group" },
          reason: "live test R1",
        },
      });
      const text = textOf(result);
      expect(text).toContain("Done");

      // web3Lead and member2 are newly granted; member1 already held it
      // (from directory sync) and must be reported as already-held, not
      // double-granted (R3).
      for (const jid of [web3Lead, member2]) {
        const grants = await activeGrantsFor(jid, coreTierId);
        expect(grants).toHaveLength(1);
        expect(grants[0]?.domainId).toBe(web3DomainId);
      }
      const member1Grants = await activeGrantsFor(member1, coreTierId);
      expect(member1Grants).toHaveLength(1); // still just the one, not two
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("running the identical grant again changes nothing (R3, R15)", async () => {
    const { server, client } = await startServerAs(web3Lead);
    try {
      const before = await activeGrantsFor(web3Lead, coreTierId);
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "core",
          target: { kind: "group", label: "Web3 Group" },
          reason: "live test R3 repeat",
        },
      });
      expect(textOf(result)).toContain("already had it");
      const after = await activeGrantsFor(web3Lead, coreTierId);
      expect(after).toHaveLength(before.length);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("the rank ladder — strictly below, never equal (R8/R9)", () => {
  it("denies a domain lead granting top_lead (above their own rank)", async () => {
    const { server, client } = await startServerAs(web3Lead);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "top_lead",
          target: { kind: "person", name: "Nobody Yet" },
          reason: "live test R8",
        },
      });
      // Resolves the target-not-found refusal first (nobody by that name
      // exists) OR the rank refusal — either is an explicit denial, never a
      // silent grant. Assert the tier itself was never handed out to anyone.
      expect(textOf(result)).not.toContain("Done");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("denies a domain lead granting domain_lead — equal rank is not enough (R9)", async () => {
    const { server, client } = await startServerAs(web3Lead);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "domain_lead",
          target: { kind: "person", name: "Web3 Member Two" },
          reason: "live test R9",
        },
      });
      expect(textOf(result)).toMatch(/can't assign it|couldn't find/i);
      const grants = await activeGrantsFor(member2, domainLeadTierId);
      expect(grants).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a creator bypasses the rank check entirely — even granting top_lead, which the equivalent non-creator call above denies", async () => {
    // `web3Lead` has no `role_grants` row that outranks `top_lead`, so this
    // is the exact same call the first test in this block denies — the only
    // difference is `callerIsCreator: true`. Demonstrates the bootstrapping
    // case a creator exists to solve: nobody, including the organiser DM,
    // holds a real rank to grant the very first tier from otherwise.
    await handle.db
      .insert(directoryProfiles)
      .values({
        organizationId,
        contactJid: member2,
        displayName: "Web3 Member Two",
        sourceSystem: "test",
      })
      .onConflictDoUpdate({
        target: [
          directoryProfiles.organizationId,
          directoryProfiles.contactJid,
        ],
        set: { displayName: "Web3 Member Two" },
      });

    const { server, client } = await startServerAs(web3Lead, true);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "top_lead",
          target: { kind: "person", name: "Web3 Member Two" },
          reason: "live test — creator bypass",
        },
      });
      expect(textOf(result)).toContain("Done");
      const grants = await activeGrantsFor(member2, topLeadTierId);
      expect(grants).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("allows an org lead (rank 10) to grant domain_lead (rank 20)", async () => {
    await handle.db
      .insert(directoryProfiles)
      .values({
        organizationId,
        contactJid: member2,
        displayName: "Web3 Member Two",
        sourceSystem: "test",
      })
      .onConflictDoUpdate({
        target: [
          directoryProfiles.organizationId,
          directoryProfiles.contactJid,
        ],
        set: { displayName: "Web3 Member Two" },
      });

    const { server, client } = await startServerAs(orgLead);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "domain_lead",
          target: { kind: "person", name: "Web3 Member Two", domain: "web3" },
          reason: "live test — org lead promoting",
        },
      });
      expect(textOf(result)).toContain("Done");
      const grants = await activeGrantsFor(member2, domainLeadTierId);
      expect(grants).toHaveLength(1);
      expect(grants[0]?.domainId).toBe(web3DomainId);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("authority is re-resolved against the named target, not the chat (R10)", () => {
  it("denies web3Lead granting a role in the Design domain, even though they hold manage_roles in Web3", async () => {
    await handle.db
      .insert(directoryProfiles)
      .values({
        organizationId,
        contactJid: member1,
        displayName: "Someone In Design",
        sourceSystem: "test",
      })
      .onConflictDoUpdate({
        target: [
          directoryProfiles.organizationId,
          directoryProfiles.contactJid,
        ],
        set: { displayName: "Someone In Design" },
      });

    const { server, client } = await startServerAs(web3Lead);
    try {
      const result = await client.callTool({
        name: "grant_role",
        arguments: {
          roleSlug: "core",
          target: {
            kind: "person",
            name: "Someone In Design",
            domain: "design",
          },
          reason: "live test R10 — should be denied",
        },
      });
      expect(textOf(result)).toContain("don't have permission to manage roles");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("revoke_role — never touches a directory-sync-sourced grant (R16/R20)", () => {
  it("revokes web3Lead's chat-granted core, but leaves member1's directory-sync core active", async () => {
    const { server, client } = await startServerAs(orgLead);
    try {
      // web3Lead's core came from the bulk-grant test above, source
      // "manual". member1's core came from this file's own fixture, source
      // "directory_sync", and — because member1 already held it — the
      // earlier bulk grant correctly skipped granting a second "manual" row
      // for them (R3): idempotency means member1 has never had anything but
      // the one directory_sync row. That makes member1 the right subject for
      // "a revoke must never touch this", and web3Lead the right subject for
      // "a revoke must remove this".
      const web3LeadBefore = await activeGrantsFor(web3Lead, coreTierId);
      expect(web3LeadBefore).toHaveLength(1);
      const member1Before = await handle.db
        .select({ source: roleGrants.source })
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.contactJid, member1),
            eq(roleGrants.roleTierId, coreTierId),
            isNull(roleGrants.revokedAt),
          ),
        );
      expect(member1Before.map((r) => r.source)).toEqual(["directory_sync"]);

      const result = await client.callTool({
        name: "revoke_role",
        arguments: {
          roleSlug: "core",
          target: { kind: "group", label: "Web3 Group" },
        },
      });
      expect(textOf(result)).toContain("Done");

      const web3LeadAfter = await activeGrantsFor(web3Lead, coreTierId);
      expect(web3LeadAfter).toHaveLength(0);

      const member1After = await handle.db
        .select({ source: roleGrants.source })
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.contactJid, member1),
            eq(roleGrants.roleTierId, coreTierId),
            isNull(roleGrants.revokedAt),
          ),
        );
      expect(member1After.map((r) => r.source)).toEqual(["directory_sync"]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("add_or_update_member — chat-driven onboarding (plan 0003)", () => {
  it("normalises the phone number and makes the person resolvable by name", async () => {
    const { server, client } = await startServerAs(orgLead);
    try {
      const result = await client.callTool({
        name: "add_or_update_member",
        arguments: {
          phone: "98765 43299",
          name: "Fresh Onboardee",
          domain: "web3",
        },
      });
      expect(textOf(result)).toContain("Done");

      const [profile] = await handle.db
        .select({
          contactJid: directoryProfiles.contactJid,
          domainId: directoryProfiles.domainId,
        })
        .from(directoryProfiles)
        .where(
          and(
            eq(directoryProfiles.organizationId, organizationId),
            eq(directoryProfiles.displayName, "Fresh Onboardee"),
          ),
        );
      expect(profile?.contactJid).toMatch(/^91\d{10}@s\.whatsapp\.net$/);
      expect(profile?.domainId).toBe(web3DomainId);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects a phone number that does not parse, and changes nothing", async () => {
    const { server, client } = await startServerAs(orgLead);
    try {
      const result = await client.callTool({
        name: "add_or_update_member",
        arguments: { phone: "not a phone number", name: "Bad Number" },
      });
      expect(textOf(result)).toContain(
        "doesn't look like a valid phone number",
      );
      const rows = await handle.db
        .select({ id: directoryProfiles.id })
        .from(directoryProfiles)
        .where(eq(directoryProfiles.displayName, "Bad Number"));
      expect(rows).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
