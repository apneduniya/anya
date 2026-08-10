/**
 * Exercises `getContactRole` and `syncGroupParticipants` against a real
 * Postgres, for the same reason `transport/repository.live.test.ts` does: the
 * upsert-then-conditional-promote behaviour isn't meaningfully testable
 * against a mock of drizzle's internals. Needs `DATABASE_URL` pointed at a
 * disposable test database — run manually via `pnpm test:live`, never in the
 * default `pnpm test` run.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts } from "../db/schema.js";
import { createFakeTransport } from "../transport/fake/index.js";
import { toJid } from "../transport/jid.js";
import { getContactRole } from "./role.js";
import { syncGroupParticipants } from "./sync.js";

const config = loadConfig();
let handle: DbHandle;

const groupJid = toJid("120363099999999999@g.us");
const memberJid = toJid("919876500001@s.whatsapp.net");
const promotedJid = toJid("919876500002@s.whatsapp.net");
const coreJid = toJid("919876500003@s.whatsapp.net");

beforeAll(() => {
  handle = connect(config.databaseUrl);
});

afterAll(async () => {
  for (const jid of [memberJid, promotedJid, coreJid]) {
    await handle.db.delete(contacts).where(eq(contacts.jid, jid));
  }
  await handle.close();
});

describe("identity sync + role read (live)", () => {
  it("upserts waAdmin for every synced participant without touching role", async () => {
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

    expect(await getContactRole(handle.db, memberJid)).toBe("member");
  });

  it("promotes member to organiser when synced as a WhatsApp admin", async () => {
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

    expect(await getContactRole(handle.db, promotedJid)).toBe("organiser");
  });

  it("never demotes someone manually set to core, even if they are not a WhatsApp admin", async () => {
    await handle.db
      .insert(contacts)
      .values({ jid: coreJid, role: "core", waAdmin: false })
      .onConflictDoUpdate({ target: contacts.jid, set: { role: "core" } });

    const transport = createFakeTransport();
    transport.setGroupParticipants(groupJid, [
      { jid: coreJid, isAdmin: false },
    ]);

    await syncGroupParticipants(
      transport,
      handle.db,
      () => new Date(),
      groupJid,
    );

    expect(await getContactRole(handle.db, coreJid)).toBe("core");
  });

  it("getContactRole returns null for a JID with no contacts row", async () => {
    expect(
      await getContactRole(handle.db, toJid("919999999999@s.whatsapp.net")),
    ).toBeNull();
  });
});
