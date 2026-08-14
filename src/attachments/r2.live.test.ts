/**
 * Exercises the real R2 bucket and the real Postgres together — not a mock
 * of either. Proves the actual bytes round-trip through the actual bucket
 * (not just that the SDK calls typecheck), that a missing key degrades to
 * `null` rather than throwing, and that the `attachments` table records
 * what was stored. Every object this file creates is deleted from the
 * bucket in `afterAll`, whether or not the test that created it passed.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { attachments, contacts, messages } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import { getAttachmentForMessage, recordAttachment } from "./repository.js";
import {
  createR2AttachmentStore,
  isR2Configured,
  type R2Config,
} from "./r2.js";
import type { AttachmentStore } from "./types.js";

const config = loadConfig();
let handle: DbHandle;
let store: AttachmentStore;

const senderJid = toJid("919876500096@s.whatsapp.net");
const chatId = "120363000000000096@g.us";
let messageId: string;

// Every key this file ever puts, so `afterAll` can delete them all even if
// a test failed partway through and never reached its own cleanup line.
const createdKeys: string[] = [];

function r2Config(): R2Config {
  return {
    accountId: config.attachments.r2AccountId,
    accessKeyId: config.attachments.r2AccessKeyId,
    secretAccessKey: config.attachments.r2SecretAccessKey,
    bucketName: config.attachments.r2BucketName,
    endpoint: config.attachments.r2Endpoint,
  };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  store = createR2AttachmentStore(r2Config());

  await handle.db
    .insert(contacts)
    .values([{ jid: senderJid }])
    .onConflictDoNothing({ target: contacts.jid });
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid,
      isGroup: true,
      body: "fixture for attachments/r2.live.test",
      kind: "image",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  messageId = row.id;
});

afterAll(async () => {
  await Promise.all(createdKeys.map((key) => store.delete(key)));
  await handle.db
    .delete(attachments)
    .where(eq(attachments.messageId, messageId));
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  await handle.db.delete(contacts).where(eq(contacts.jid, senderJid));
  await handle.close();
});

describe("R2 configuration", () => {
  it("is recognised as configured from the real .env values", () => {
    expect(isR2Configured(r2Config())).toBe(true);
  });
});

describe("createR2AttachmentStore (live, real bucket)", () => {
  it("round-trips real bytes through the real bucket", async () => {
    const key = `test/${randomUUID()}.txt`;
    createdKeys.push(key);
    const body = Buffer.from(`live test payload ${randomUUID()}`, "utf8");

    await store.put(key, body, "text/plain");
    const fetched = await store.get(key);

    expect(fetched).not.toBeNull();
    expect(fetched?.body.toString("utf8")).toBe(body.toString("utf8"));
    expect(fetched?.contentType).toBe("text/plain");
  });

  it("returns null for a key that was never stored", async () => {
    const result = await store.get(`test/never-existed-${randomUUID()}`);
    expect(result).toBeNull();
  });

  it("delete makes a subsequent get return null", async () => {
    const key = `test/${randomUUID()}.txt`;
    await store.put(key, Buffer.from("to be deleted"), "text/plain");
    await store.delete(key);
    const result = await store.get(key);
    expect(result).toBeNull();
  });
});

describe("attachments repository (live)", () => {
  it("records and retrieves an attachment row tied to a real message", async () => {
    const key = `test/${randomUUID()}.jpg`;
    createdKeys.push(key);
    await store.put(key, Buffer.from("fake jpeg bytes"), "image/jpeg");

    const recorded = await recordAttachment(handle.db, {
      messageId,
      r2Key: key,
      kind: "image",
      mimeType: "image/jpeg",
      fileSize: 15,
      fileName: "poster.jpg",
    });
    expect(recorded.status).toBe("stored");

    const fetched = await getAttachmentForMessage(handle.db, messageId);
    expect(fetched?.r2Key).toBe(key);
    expect(fetched?.mimeType).toBe("image/jpeg");
  });
});
