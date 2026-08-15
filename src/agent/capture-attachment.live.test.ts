/**
 * `captureAttachment` (exported from `handle-message.ts`) against the real
 * R2 bucket and the real Postgres together — proves an inbound message
 * with a fake-but-real-shaped `attachment.download()` actually lands as a
 * real object in the real bucket, with a matching `attachments` row, and
 * that a message with no attachment, or a download failure, degrades to a
 * no-op rather than throwing back into `handleIncomingMessage`'s caller.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createR2AttachmentStore, type R2Config } from "../attachments/r2.js";
import {
  getAttachmentForMessage,
  loadAttachmentOrphanCandidates,
  recordAttachment,
} from "../attachments/repository.js";
import type { AttachmentStore } from "../attachments/types.js";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { attachments, contacts, messages } from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import { captureAttachment } from "./handle-message.js";

const config = loadConfig();
let handle: DbHandle;
let store: AttachmentStore;
const log = createLogger({ level: "silent", pretty: false });

const senderJid = toJid("919876500097@s.whatsapp.net");
const chatId = "120363000000000097@g.us";

function r2Config(): R2Config {
  return {
    accountId: config.attachments.r2AccountId,
    accessKeyId: config.attachments.r2AccessKeyId,
    secretAccessKey: config.attachments.r2SecretAccessKey,
    bucketName: config.attachments.r2BucketName,
    endpoint: config.attachments.r2Endpoint,
  };
}

async function makeMessageRow(): Promise<string> {
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid,
      isGroup: true,
      body: "",
      kind: "image",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  return row.id;
}

function fakeMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: randomUUID(),
    chatId: toJid(chatId),
    senderJid,
    senderName: "Test Sender",
    isGroup: true,
    kind: "image",
    text: null,
    image: null,
    voiceNote: null,
    attachment: null,
    isMentioned: false,
    isCommand: false,
    mentionedJids: [],
    repliedTo: null,
    readReceiptKey: null,
    sentAt: new Date(),
    raw: {},
    ...overrides,
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  store = createR2AttachmentStore(r2Config());
  await handle.db
    .insert(contacts)
    .values([{ jid: senderJid }])
    .onConflictDoNothing({ target: contacts.jid });
});

afterAll(async () => {
  // `attachments` FK-references `messages` — must go first, same lesson as
  // `memory/repository.live.test.ts` and `attachments/r2.live.test.ts` hit
  // earlier for the analogous `memories`/`messages` ordering.
  const rows = await handle.db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.chatId, chatId));
  for (const row of rows) {
    await handle.db
      .delete(attachments)
      .where(eq(attachments.messageId, row.id));
  }
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.db.delete(contacts).where(eq(contacts.jid, senderJid));
  await handle.close();
});

describe("captureAttachment (live)", () => {
  it("uploads a real object to the real bucket and records a matching row", async () => {
    const messageId = await makeMessageRow();
    const bytes = Buffer.from(`live capture test ${randomUUID()}`);
    const message = fakeMessage({
      attachment: {
        kind: "image",
        mimeType: "image/jpeg",
        fileName: "poster.jpg",
        fileSize: null,
        download: async () => bytes,
      },
    });

    await captureAttachment(
      { db: handle.db, log, attachmentStore: store },
      message,
      messageId,
    );

    const recorded = await getAttachmentForMessage(handle.db, messageId);
    expect(recorded).not.toBeNull();
    expect(recorded?.mimeType).toBe("image/jpeg");
    expect(recorded?.fileSize).toBe(bytes.byteLength);

    const fetched = recorded ? await store.get(recorded.r2Key) : null;
    expect(fetched?.body.toString()).toBe(bytes.toString());

    // Cleanup this test's own object — not covered by afterAll, which only
    // owns DB rows.
    if (recorded) await store.delete(recorded.r2Key);
  });

  it("is a no-op when the message has no attachment", async () => {
    const messageId = await makeMessageRow();
    const message = fakeMessage({ attachment: null });

    await captureAttachment(
      { db: handle.db, log, attachmentStore: store },
      message,
      messageId,
    );

    expect(await getAttachmentForMessage(handle.db, messageId)).toBeNull();
  });

  it("is a no-op when attachmentStore is null (R2 not configured)", async () => {
    const messageId = await makeMessageRow();
    const message = fakeMessage({
      attachment: {
        kind: "image",
        mimeType: "image/jpeg",
        fileName: null,
        fileSize: null,
        download: async () => {
          throw new Error("must not be called when attachmentStore is null");
        },
      },
    });

    await captureAttachment(
      { db: handle.db, log, attachmentStore: null },
      message,
      messageId,
    );

    expect(await getAttachmentForMessage(handle.db, messageId)).toBeNull();
  });

  it("is a no-op when sourceMessageId is null, without ever calling download()", async () => {
    let called = false;
    const message = fakeMessage({
      attachment: {
        kind: "image",
        mimeType: "image/jpeg",
        fileName: null,
        fileSize: null,
        download: async () => {
          called = true;
          return Buffer.from("x");
        },
      },
    });

    await captureAttachment(
      { db: handle.db, log, attachmentStore: store },
      message,
      null,
    );

    expect(called).toBe(false);
  });

  it("degrades safely (never throws) when download() fails, and records no row", async () => {
    const messageId = await makeMessageRow();
    const message = fakeMessage({
      attachment: {
        kind: "video",
        mimeType: "video/mp4",
        fileName: null,
        fileSize: null,
        download: async () => {
          throw new Error("simulated download failure");
        },
      },
    });

    await expect(
      captureAttachment(
        { db: handle.db, log, attachmentStore: store },
        message,
        messageId,
      ),
    ).resolves.toBeUndefined();
    expect(await getAttachmentForMessage(handle.db, messageId)).toBeNull();
  });
});

describe("orphan sweep finds an object whose row never landed", () => {
  it("returns a message that could carry an attachment but has none, and skips one that does", async () => {
    // The R2 put succeeds and the follow-up insert fails: an object with no row,
    // which `loadStoredBefore` can never see and `AttachmentStore` cannot list.
    // Simulated by inserting the message and simply not inserting the row —
    // which is exactly the state that failure leaves behind.
    const [orphan] = await handle.db
      .insert(messages)
      .values({
        chatId,
        senderJid,
        isGroup: true,
        body: "",
        kind: "image",
        sentAt: new Date(Date.now() - 10 * 60_000),
        sourceVendor: "test",
      })
      .returning({ id: messages.id });
    if (!orphan) throw new Error("fixture message insert returned no row");

    // A message of the same kind that *did* record its attachment. It must not
    // appear: the normal eviction path owns it, and sweeping it would delete a
    // live object out from under a row that still says "stored".
    const [tracked] = await handle.db
      .insert(messages)
      .values({
        chatId,
        senderJid,
        isGroup: true,
        body: "",
        kind: "image",
        sentAt: new Date(Date.now() - 10 * 60_000),
        sourceVendor: "test",
      })
      .returning({ id: messages.id });
    if (!tracked) throw new Error("fixture message insert returned no row");
    await recordAttachment(handle.db, {
      messageId: tracked.id,
      r2Key: `attachments/${tracked.id}`,
      kind: "image",
      mimeType: "image/jpeg",
      fileSize: 3,
      fileName: null,
    });

    // A plain text message must not be swept either, or the job issues a delete
    // per ordinary chat line.
    const [text] = await handle.db
      .insert(messages)
      .values({
        chatId,
        senderJid,
        isGroup: true,
        body: "just talking",
        kind: "text",
        sentAt: new Date(Date.now() - 10 * 60_000),
        sourceVendor: "test",
      })
      .returning({ id: messages.id });
    if (!text) throw new Error("fixture message insert returned no row");

    const candidates = await loadAttachmentOrphanCandidates(
      handle.db,
      new Date(),
    );
    expect(candidates).toContain(orphan.id);
    expect(candidates).not.toContain(tracked.id);
    expect(candidates).not.toContain(text.id);
  });
});
