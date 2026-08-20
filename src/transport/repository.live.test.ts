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
import {
  ANYA_CONTACT_JID,
  isContinuationOfAnyaReply,
  recordInboundMessage,
  recordOutboundMessage,
} from "./repository.js";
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
    image: null,
    voiceNote: null,
    attachment: null,
    isMentioned: false,
    isCommand: false,
    mentionedJids: [],
    repliedTo: null,
    readReceiptKey: null,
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

  it("never resets waAdmin, which identity/sync.ts owns exclusively", async () => {
    await handle.db
      .update(contacts)
      .set({ waAdmin: true })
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
    expect(contact?.waAdmin).toBe(true);
    expect(contact?.waAdmin).toBe(true);
  });

  /**
   * `senderName` is nullable — the vendor doesn't always supply a push name —
   * and the upsert used to write it straight through, so one nameless message
   * permanently erased a name we already had.
   *
   * Not merely cosmetic: `agent/history.ts` used to fall back to the JID when
   * it had no name, and a WhatsApp JID *is* the phone number, so a single
   * null put a community member's number into every model prompt for that
   * chat from then on. Both halves are fixed — the name survives, and the
   * fallback is a pseudonym — but this is the one that stops the data loss.
   */
  it("does not erase a known push name when a later message arrives without one", async () => {
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ senderName: "Rahul" }),
      "zaileys",
    );
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ senderName: null }),
      "zaileys",
    );

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, senderJid),
    });
    expect(contact?.pushName).toBe("Rahul");
  });

  it("still records a new push name when the vendor supplies one", async () => {
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ senderName: "Rahul" }),
      "zaileys",
    );
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ senderName: "Rahul S" }),
      "zaileys",
    );

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, senderJid),
    });
    expect(contact?.pushName).toBe("Rahul S");
  });
});

/**
 * `messages` was written from the inbound path only — the zaileys adapter
 * drops `isFromMe` before normalising, and `send`/`sendSticker` persisted
 * nothing — so the block `agent/history.ts` labels "Recent messages in this
 * chat" held one side of the conversation. The model read a run of
 * unanswered questions, which is the shape that makes it re-query or
 * contradict an answer it gave one turn earlier.
 */
describe("recordOutboundMessage (live)", () => {
  /**
   * Its own chat, deliberately. `chatId` above is byte-for-byte the same JID
   * `agent/handle-message.live.test.ts` uses, and that file now sends replies
   * — which this change makes get recorded — so counting Anya's rows in the
   * shared chat counts theirs too. Exactly the cross-file fixture collision
   * `vitest.live.config.ts`'s own header already documents for two other
   * files; adding a third instance would have been avoidable.
   */
  const outboundChatId = toJid("120363000000000009@g.us");

  afterAll(async () => {
    // Messages only. Anya's `contacts` row is intentionally left alone: other
    // live-test files write messages that reference it, and deleting it would
    // trip the foreign key depending on run order.
    await handle.db.delete(messages).where(eq(messages.chatId, outboundChatId));
  });

  it("records Anya's own reply so history shows both sides", async () => {
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({
        chatId: outboundChatId,
        text: "anya what tasks are open?",
      }),
      "zaileys",
    );
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: outboundChatId,
      isGroup: true,
      body: "3 open: venue, speakers, swag.",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "zaileys",
    });

    const rows = await handle.db
      .select()
      .from(messages)
      .where(eq(messages.chatId, outboundChatId));
    const fromAnya = rows.filter((r) => r.senderJid === ANYA_CONTACT_JID);
    expect(fromAnya).toHaveLength(1);
    expect(fromAnya[0]?.body).toBe("3 open: venue, speakers, swag.");
    // Both sides present — the whole point of the change.
    expect(rows.filter((r) => r.senderJid === senderJid)).toHaveLength(1);
  });

  it("creates Anya's own contact row so the message foreign key holds", async () => {
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: outboundChatId,
      isGroup: true,
      body: "on it",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "zaileys",
    });

    const contact = await handle.db.query.contacts.findFirst({
      where: eq(contacts.jid, ANYA_CONTACT_JID),
    });
    expect(contact?.pushName).toBe("Anya");
  });
});

/**
 * The free, DB-backed signal behind `agent/triggers.ts`'s
 * `createSameSenderContinuationRule` — see that function's own doc comment
 * for why `createdAt` (insertion order), not `sentAt`, is what "most recent"
 * means here.
 */
describe("isContinuationOfAnyaReply (live)", () => {
  const continuationChatId = toJid("120363000000000010@g.us");
  const otherSenderJid = toJid("919876500001@s.whatsapp.net");

  afterAll(async () => {
    await handle.db
      .delete(messages)
      .where(eq(messages.chatId, continuationChatId));
    await handle.db.delete(contacts).where(eq(contacts.jid, otherSenderJid));
  });

  it("is true for a (human, Anya, same human) sequence — them continuing right after her reply", async () => {
    const since = new Date();
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "anya what's up" }),
      "zaileys",
    );
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: continuationChatId,
      isGroup: true,
      body: "not much!",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "zaileys",
    });
    const followUpId = await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "cool, anyway" }),
      "zaileys",
    );

    await expect(
      isContinuationOfAnyaReply(
        handle.db,
        continuationChatId,
        senderJid,
        since,
        followUpId === null ? [] : [followUpId],
      ),
    ).resolves.toBe(true);
  });

  it("is false for a (human, Anya, different human) sequence", async () => {
    const since = new Date();
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "anya what's up" }),
      "zaileys",
    );
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: continuationChatId,
      isGroup: true,
      body: "not much!",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "zaileys",
    });
    const differentPersonId = await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({
        chatId: continuationChatId,
        senderJid: otherSenderJid,
        senderName: "Someone Else",
        text: "wait what are we talking about",
      }),
      "zaileys",
    );

    await expect(
      isContinuationOfAnyaReply(
        handle.db,
        continuationChatId,
        otherSenderJid,
        since,
        differentPersonId === null ? [] : [differentPersonId],
      ),
    ).resolves.toBe(false);
  });

  it("is false outside the time window — Anya's reply is older than `since`", async () => {
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "anya what's up" }),
      "zaileys",
    );
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: continuationChatId,
      isGroup: true,
      body: "not much!",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "zaileys",
    });
    const followUpId = await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "cool, anyway" }),
      "zaileys",
    );

    // A window starting in the future can never include a row already
    // inserted at real wall-clock "now" — deterministic without a sleep.
    const sinceInTheFuture = new Date(Date.now() + 60_000);
    await expect(
      isContinuationOfAnyaReply(
        handle.db,
        continuationChatId,
        senderJid,
        sinceInTheFuture,
        followUpId === null ? [] : [followUpId],
      ),
    ).resolves.toBe(false);
  });

  it("is false unconditionally when excludeMessageIds is empty — a deduplicated redelivery has nothing to exclude", async () => {
    await expect(
      isContinuationOfAnyaReply(
        handle.db,
        continuationChatId,
        senderJid,
        new Date(0),
        [],
      ),
    ).resolves.toBe(false);
  });

  /**
   * Greptile P1, caught in review 2026-08-15: an automation's `post_to_group`
   * (`tools/automations/output-server.ts`) writes an outbound row through the
   * same `recordOutboundMessage` a real conversational reply uses, with no
   * field distinguishing the two except `sourceVendor: "automation"`.
   * Without checking it, a scheduled automation firing right after some
   * unrelated person's ordinary message would be read as "Anya just replied
   * to that person" — bypassing the shared cooldown on their next message for
   * a conversation that never happened.
   */
  it("is false when the most recent Anya row is an automation's proactive post, not a reply", async () => {
    const since = new Date();
    await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "see you all tomorrow" }),
      "zaileys",
    );
    // An automation firing shortly after — unrelated to the human message
    // above, and not a reply to anyone.
    await recordOutboundMessage(handle.db, () => new Date(), {
      chatId: continuationChatId,
      isGroup: true,
      body: "Reminder: submit your talk proposals by Friday.",
      kind: "text",
      providerMessageId: randomUUID(),
      sourceVendor: "automation",
    });
    const followUpId = await recordInboundMessage(
      handle.db,
      () => new Date(),
      makeMessage({ chatId: continuationChatId, text: "sounds good" }),
      "zaileys",
    );

    await expect(
      isContinuationOfAnyaReply(
        handle.db,
        continuationChatId,
        senderJid,
        since,
        followUpId === null ? [] : [followUpId],
      ),
    ).resolves.toBe(false);
  });
});
