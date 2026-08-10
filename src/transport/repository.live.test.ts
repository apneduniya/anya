/**
 * Exercises `recordInboundMessage` against a real Postgres — the transactional
 * upsert-then-insert ordering and the dedup ON CONFLICT behaviour aren't
 * meaningfully testable against a mock of drizzle's internals, and this repo
 * has no existing DB-mocking convention to follow instead (per the review that
 * flagged this as an open seam). Needs `DATABASE_URL` pointed at a disposable
 * test database — run manually via `pnpm test:live`, never in the default
 * `pnpm test` run. See agents/workflows/testing.md.
 *
 * `DATABASE_URL` is read via `loadConfig`, not a bare `process.env` reference,
 * so this file still honours "no module reads process.env except config/."
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, messages } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { toJid } from "./jid.js";
import { recordInboundMessage } from "./repository.js";
import type { InboundMessage } from "./types.js";

const config = loadConfig();
let handle: DbHandle;

const senderJid = toJid("919876500000@s.whatsapp.net");
const chatId = toJid("120363000000000000@g.us");

function makeMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: randomUUID(),
    chatId,
    senderJid,
    senderName: "Test Sender",
    isGroup: true,
    kind: "text",
    text: "hello from a live test",
    isMentioned: false,
    isCommand: false,
    sentAt: new Date(),
    raw: { text: "hello from a live test", isForwarded: false },
    ...overrides,
  };
}

beforeAll(() => {
  handle = connect(config.databaseUrl);
});

afterAll(async () => {
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.db.delete(contacts).where(eq(contacts.jid, senderJid));
  await handle.close();
});

describe("recordInboundMessage (live)", () => {
  it("upserts the sender's contact before inserting the message", async () => {
    const message = makeMessage();
    await recordInboundMessage(handle.db, () => new Date(), message, "zaileys");

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, senderJid),
    });
    expect(contact?.pushName).toBe("Test Sender");

    const row = await handle.db.query.messages.findFirst({
      where: eq(messages.providerMessageId, message.id ?? ""),
    });
    expect(row?.sourceVendor).toBe("zaileys");
    expect(row?.body).toBe("hello from a live test");
  });

  it("strips text/body from rawPayload before archiving", async () => {
    const message = makeMessage();
    await recordInboundMessage(handle.db, () => new Date(), message, "zaileys");

    const row = await handle.db.query.messages.findFirst({
      where: eq(messages.providerMessageId, message.id ?? ""),
    });
    expect(row?.rawPayload).not.toHaveProperty("text");
    expect(row?.rawPayload).toMatchObject({ isForwarded: false });
  });

  it("is idempotent: recording the same providerMessageId twice inserts once", async () => {
    const message = makeMessage();
    await recordInboundMessage(handle.db, () => new Date(), message, "zaileys");
    await recordInboundMessage(handle.db, () => new Date(), message, "zaileys");

    const rows = await handle.db.query.messages.findMany({
      where: eq(messages.providerMessageId, message.id ?? ""),
    });
    expect(rows).toHaveLength(1);
  });

  it("does not deduplicate messages with a null providerMessageId", async () => {
    const first = makeMessage({ id: null });
    const second = makeMessage({ id: null });
    await recordInboundMessage(handle.db, () => new Date(), first, "zaileys");
    await recordInboundMessage(handle.db, () => new Date(), second, "zaileys");

    const rows = await handle.db.query.messages.findMany({
      where: eq(messages.chatId, chatId),
    });
    const nullIdRows = rows.filter((r) => r.providerMessageId === null);
    expect(nullIdRows.length).toBeGreaterThanOrEqual(2);
  });

  it("never resets role/waAdmin on a contact that identity/ has already promoted", async () => {
    await handle.db
      .update(contacts)
      .set({ role: "organiser", waAdmin: true })
      .where(eq(contacts.jid, senderJid));

    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage(),
      "zaileys",
    );

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, senderJid),
    });
    expect(contact?.role).toBe("organiser");
    expect(contact?.waAdmin).toBe(true);
  });
});
