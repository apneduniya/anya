/**
 * Proves the archive's safety-critical property against a real Postgres:
 * a DM message is visible only to its own participant or an asker who
 * counts as the organiser role, while a group message is visible to
 * anyone — this is the exact property the chat archive plan's DM-privacy
 * decision depends on (see that plan's callout on why a naive "span
 * everything" search would leak private conversations). Also proves
 * full-text matching over both message body and attachment file name.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attachments, contacts, messages } from "../db/schema.js";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { toJid } from "../transport/jid.js";
import type { Jid } from "../transport/types.js";
import { searchArchive } from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

const priya = toJid("919876500101@s.whatsapp.net");
const rahul = toJid("919876500102@s.whatsapp.net");
const groupChatId = "120363000000000101@g.us";
const priyaDmChatId = priya; // WhatsApp: a DM's chatId IS the peer's own jid

async function insertMessage(overrides: {
  chatId: string;
  isGroup: boolean;
  senderJid: Jid;
  body: string;
}): Promise<string> {
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId: overrides.chatId,
      senderJid: overrides.senderJid,
      isGroup: overrides.isGroup,
      body: overrides.body,
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  return row.id;
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }])
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  const rows = await handle.db
    .select({ id: messages.id })
    .from(messages)
    .where(inArray(messages.senderJid, [priya, rahul]));
  for (const row of rows) {
    await handle.db.delete(attachments).where(eq(attachments.messageId, row.id));
  }
  await handle.db.delete(messages).where(inArray(messages.senderJid, [priya, rahul]));
  await handle.db.delete(contacts).where(eq(contacts.jid, priya));
  await handle.db.delete(contacts).where(eq(contacts.jid, rahul));
  await handle.close();
});

describe("searchArchive — group vs DM visibility (live)", () => {
  it("shows a group message to anyone, subject or not", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      body: `group message ${marker} about the venue`,
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: rahul, isOrganiser: false },
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });

  it("hides a DM message from someone who isn't the participant and isn't an organiser", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `private dm content ${marker}`,
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: rahul, isOrganiser: false },
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(false);
  });

  it("shows a DM message to its own participant", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `priya's own dm ${marker}`,
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: priya, isOrganiser: false },
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });

  it("shows a DM message to an asker who counts as the organiser role", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `dm visible to organisers ${marker}`,
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: rahul, isOrganiser: true },
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });
});

describe("searchArchive — full-text matching (live)", () => {
  it("matches on message body content", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: rahul,
      body: `distinctivekeyword${marker} appears here`,
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: priya, isOrganiser: false },
      `distinctivekeyword${marker}`,
    );
    expect(results.length).toBeGreaterThan(0);
  });

  it("matches on an attachment's file name, not just the message body", async () => {
    // No hyphens — a realistic filename token, and deliberately distinct
    // from testing Postgres's separate (and separately real) hyphen-
    // tokenization behavior, which isn't what this test is about.
    const marker = randomUUID().replace(/-/g, "");
    const messageId = await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: rahul,
      body: "",
    });
    await handle.db.insert(attachments).values({
      messageId,
      r2Key: `test/${messageId}`,
      kind: "document",
      mimeType: "application/pdf",
      fileName: `eventposter${marker}.pdf`,
      status: "stored",
    });

    const results = await searchArchive(
      handle.db,
      { askerJid: priya, isOrganiser: false },
      `eventposter${marker}`,
    );
    expect(results.some((r) => r.attachment?.fileName === `eventposter${marker}.pdf`)).toBe(
      true,
    );
  });

  it("degrades to a plain recency read on blank query text, rather than throwing", async () => {
    const results = await searchArchive(
      handle.db,
      { askerJid: priya, isOrganiser: false },
      "   ",
    );
    expect(Array.isArray(results)).toBe(true);
  });
});
