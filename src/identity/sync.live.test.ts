/**
 * Exercises `syncGroupParticipants` against a real Postgres — the upsert
 * behaviour isn't meaningfully testable against a mock of drizzle's
 * internals. Needs `DATABASE_URL` pointed at a disposable test database —
 * run manually via `pnpm test:live`, never in the default `pnpm test` run.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import {
  contacts,
  organizations,
  roleGrants,
  roleTiers,
} from "../db/schema.js";
import { createFakeTransport } from "../transport/fake/index.js";
import { toJid } from "../transport/jid.js";
import { syncGroupParticipants } from "./sync.js";

const config = loadConfig();
let handle: DbHandle;

const groupJid = toJid("120363099999999999@g.us");
const memberJid = toJid("919876500001@s.whatsapp.net");
const promotedJid = toJid("919876500002@s.whatsapp.net");
const grantedJid = toJid("919876500003@s.whatsapp.net");

beforeAll(() => {
  handle = connect(config.databaseUrl);
});

afterAll(async () => {
  for (const jid of [memberJid, promotedJid, grantedJid]) {
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  }
  // The organization this file creates has a fixed slug and a UNIQUE index on
  // it, so leaving it behind made the suite runnable exactly once per
  // database — the second run collided on insert. Cleaning it up here (its
  // role_tiers and role_grants cascade with it) is what makes these tests
  // re-runnable, which a live suite has to be.
  await handle.db
    .delete(organizations)
    .where(eq(organizations.slug, "sync-live-test"));
  await handle.close();
});

describe("syncGroupParticipants (live)", () => {
  it("upserts waAdmin for every synced participant", async () => {
    const transport = createFakeTransport();
    transport.setGroupParticipants(groupJid, [
      { jid: memberJid, isAdmin: false },
    ]);

    await syncGroupParticipants(
      transport,
      handle.db,
      () => new Date(),
      groupJid,
    );

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, memberJid),
    });
    expect(contact?.waAdmin).toBe(false);
  });

  it("records waAdmin: true for a synced WhatsApp admin", async () => {
    const transport = createFakeTransport();
    transport.setGroupParticipants(groupJid, [
      { jid: promotedJid, isAdmin: true },
    ]);

    await syncGroupParticipants(
      transport,
      handle.db,
      () => new Date(),
      groupJid,
    );

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, promotedJid),
    });
    expect(contact?.waAdmin).toBe(true);
  });

  it("never creates, modifies, or removes a role_grants row — ADR 0008's whole point", async () => {
    const [org] = await handle.db
      .insert(organizations)
      .values({ slug: "sync-live-test", name: "Sync Live Test" })
      .returning();
    const orgId = org?.id;
    if (!orgId) throw new Error("expected an inserted organization");

    const [tier] = await handle.db
      .insert(roleTiers)
      .values({
        organizationId: orgId,
        slug: "core",
        name: "Core",
        capabilities: {},
      })
      .returning();
    const tierId = tier?.id;
    if (!tierId) throw new Error("expected an inserted role tier");

    await handle.db.insert(contacts).values({ jid: grantedJid });
    await handle.db.insert(roleGrants).values({
      organizationId: orgId,
      contactJid: grantedJid,
      domainId: null,
      roleTierId: tierId,
    });

    const before = await handle.db.query.roleGrants.findMany({
      where: eq(roleGrants.contactJid, grantedJid),
    });

    const transport = createFakeTransport();
    transport.setGroupParticipants(groupJid, [
      { jid: grantedJid, isAdmin: true },
    ]);
    await syncGroupParticipants(
      transport,
      handle.db,
      () => new Date(),
      groupJid,
    );

    const after = await handle.db.query.roleGrants.findMany({
      where: eq(roleGrants.contactJid, grantedJid),
    });
    expect(after).toEqual(before);

    await handle.db.delete(organizations).where(eq(organizations.id, orgId)); // cascades
  });
});
