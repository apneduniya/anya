import type { TurnScope } from "../scope/index.js";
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
/** Search from the asker's own DM — the narrowest room, so every assertion
 * below is about entitlement rather than the room half. */
const dmTurn: TurnScope = {
  kind: "dm",
  peerJid: toJid("919876500999@s.whatsapp.net"),
};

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
    await handle.db
      .delete(attachments)
      .where(eq(attachments.messageId, row.id));
  }
  await handle.db
    .delete(messages)
    .where(inArray(messages.senderJid, [priya, rahul]));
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
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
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
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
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
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(results.some((r) => r.body.includes(marker))).toBe(true);
  });

  // Inverted 2026-08-12 (plan 0001 §6 Q1). This asserted the opposite: that
  // holding the organiser role made every private DM in the archive
  // searchable, verbatim. That bypass was the largest privacy surface in the
  // system, appeared in no ADR, and is now gone — there is no role, Creator
  // included, that reads a conversation it was not part of.
  it("hides a DM message from everyone but its own participant, including an organiser", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: priyaDmChatId,
      isGroup: false,
      senderJid: priya,
      body: `private dm ${marker}`,
    });

    const asOrganiser = await searchArchive(
      handle.db,
      {
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      marker,
    );
    expect(asOrganiser.some((r) => r.body.includes(marker))).toBe(false);

    const asParticipant = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      { kind: "dm", peerJid: priya },
      marker,
    );
    expect(asParticipant.some((r) => r.body.includes(marker))).toBe(true);
  });

  it("hides a group message from someone who is not in that group", async () => {
    const marker = randomUUID();
    await insertMessage({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      body: `group only ${marker}`,
    });

    const outsider = await searchArchive(
      handle.db,
      { askerJid: rahul, groupJids: new Set(), roleTierIds: new Set() },
      dmTurn,
      marker,
    );
    expect(outsider.some((r) => r.body.includes(marker))).toBe(false);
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
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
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
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      `eventposter${marker}`,
    );
    expect(
      results.some(
        (r) => r.attachment?.fileName === `eventposter${marker}.pdf`,
      ),
    ).toBe(true);
  });

  it("degrades to a plain recency read on blank query text, rather than throwing", async () => {
    const results = await searchArchive(
      handle.db,
      {
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      },
      dmTurn,
      "   ",
    );
    expect(Array.isArray(results)).toBe(true);
  });
});
