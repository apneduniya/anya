import type { TurnScope } from "../../scope/index.js";
/**
 * Proves the real thing a session actually does: a real MCP client calling
 * `search_chat_history`/`send_attachment` against a real HTTP server backed
 * by real Postgres data and a real R2 bucket. `sendAttachment` itself goes
 * through the fake WhatsApp transport (`transport/fake/`) — this repo has
 * no real paired WhatsApp session to test actual delivery against, so this
 * proves everything up to and including the real call into that port with
 * the real, fetched-from-R2 bytes, which is the boundary this codebase
 * actually controls.
 *
 * Central concern, same as `tools/memory/server.live.test.ts`'s: the
 * DM-privacy property holds even when a different person's server is asked
 * to search for or retrieve content it has no business surfacing — for
 * `send_attachment` specifically, even when handed a real, valid message id
 * for content that isn't theirs.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ArchiveAsker } from "../../archive/repository.js";
import {
  createR2AttachmentStore,
  type R2Config,
} from "../../attachments/r2.js";
import { recordAttachment } from "../../attachments/repository.js";
import type { AttachmentStore } from "../../attachments/types.js";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import { attachments, contacts, messages } from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import {
  createFakeTransport,
  type FakeTransport,
} from "../../transport/fake/index.js";
import { toJid } from "../../transport/jid.js";
import {
  startArchiveToolServer,
  type ArchiveToolServerDeps,
} from "./server.js";

const config = loadConfig();
let handle: DbHandle;
let store: AttachmentStore;

const priya = toJid("919876500103@s.whatsapp.net");
const rahul = toJid("919876500104@s.whatsapp.net");
/** Search from the asker's own DM — the narrowest room, so every assertion
 * below is about entitlement rather than the room half. */
const dmTurn: TurnScope = {
  kind: "dm",
  peerJid: toJid("919876500999@s.whatsapp.net"),
};

const groupChatId = toJid("120363000000000103@g.us");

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

async function connectClient(url: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  return (
    (content as Array<{ type: string; text?: string }> | undefined)
      ?.map((c) => c.text ?? "")
      .join("\n") ?? ""
  );
}

function defaultDeps(
  asker: ArchiveAsker,
  overrides: Partial<ArchiveToolServerDeps> = {},
): ArchiveToolServerDeps {
  return {
    db: handle.db,
    asker,
    turn: dmTurn,
    currentChatId: groupChatId,
    whatsapp: null,
    attachmentStore: null,
    log: createLogger({ level: "silent", pretty: false }),
    ...overrides,
  };
}

async function insertMessageWithAttachment(overrides: {
  chatId: string;
  isGroup: boolean;
  senderJid: string;
  fileBytes: Buffer;
}): Promise<{ messageId: string; r2Key: string }> {
  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId: overrides.chatId,
      senderJid: overrides.senderJid,
      isGroup: overrides.isGroup,
      body: "",
      kind: "image",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  const r2Key = `test/${row.id}`;
  await store.put(r2Key, overrides.fileBytes, "image/jpeg");
  await recordAttachment(handle.db, {
    messageId: row.id,
    r2Key,
    kind: "image",
    mimeType: "image/jpeg",
    fileName: "poster.jpg",
  });
  return { messageId: row.id, r2Key };
}

describe("startArchiveToolServer — search_chat_history (live)", () => {
  it("finds a real group message through a real MCP client call", async () => {
    const marker = randomUUID();
    await handle.db.insert(messages).values({
      chatId: groupChatId,
      senderJid: priya,
      isGroup: true,
      body: `group content ${marker} about the venue`,
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    });

    const server = await startArchiveToolServer(
      defaultDeps({
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      }),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "search_chat_history",
      arguments: { query: marker },
    });
    expect(textOf(result)).toContain(marker);

    await client.close();
    await server.close();
  });

  it("the search tool schema has no jid-shaped input at all — just a query string", async () => {
    const server = await startArchiveToolServer(
      defaultDeps({
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      }),
    );
    const client = await connectClient(server.url);
    const tools = await client.listTools();
    const searchTool = tools.tools.find(
      (t) => t.name === "search_chat_history",
    );
    expect(searchTool).toBeDefined();
    expect(
      Object.keys(
        (searchTool?.inputSchema.properties ?? {}) as Record<string, unknown>,
      ),
    ).toEqual(["query"]);
    await client.close();
    await server.close();
  });

  it("a non-organiser's server cannot surface a different person's DM even when directly searched for", async () => {
    const marker = randomUUID();
    // priya's own DM with Anya — chatId is priya's own jid, isGroup false.
    await handle.db.insert(messages).values({
      chatId: priya,
      senderJid: priya,
      isGroup: false,
      body: `priya's private dm content ${marker}`,
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    });

    // rahul's server — rahul is not the DM participant and not an organiser.
    const server = await startArchiveToolServer(
      defaultDeps({
        askerJid: rahul,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      }),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "search_chat_history",
      arguments: { query: marker },
    });
    expect(textOf(result)).not.toContain(marker);
    expect(textOf(result)).toContain("Nothing matching");

    await client.close();
    await server.close();
  });
});

describe("startArchiveToolServer — send_attachment (live)", () => {
  it("the send tool schema has no jid-shaped input at all — just a message id", async () => {
    const server = await startArchiveToolServer(
      defaultDeps({
        askerJid: priya,
        groupJids: new Set([toJid(groupChatId)]),
        roleTierIds: new Set(),
      }),
    );
    const client = await connectClient(server.url);
    const tools = await client.listTools();
    const sendTool = tools.tools.find((t) => t.name === "send_attachment");
    expect(sendTool).toBeDefined();
    expect(
      Object.keys(
        (sendTool?.inputSchema.properties ?? {}) as Record<string, unknown>,
      ),
    ).toEqual(["messageId"]);
    await client.close();
    await server.close();
  });

  it("actually calls the real transport with the real bytes fetched from the real bucket, for a visible group attachment", async () => {
    const bytes = Buffer.from(`live send test ${randomUUID()}`);
    const { messageId } = await insertMessageWithAttachment({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      fileBytes: bytes,
    });
    const fakeTransport: FakeTransport = createFakeTransport();
    await fakeTransport.start();

    const server = await startArchiveToolServer(
      defaultDeps(
        {
          askerJid: rahul,
          groupJids: new Set([toJid(groupChatId)]),
          roleTierIds: new Set(),
        },
        {
          currentChatId: groupChatId,
          whatsapp: fakeTransport,
          attachmentStore: store,
        },
      ),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "send_attachment",
      arguments: { messageId },
    });
    expect(textOf(result)).toBe("Sent.");
    expect(fakeTransport.sentAttachments).toHaveLength(1);
    expect(fakeTransport.sentAttachments[0]?.chatId).toBe(groupChatId);
    expect(fakeTransport.sentAttachments[0]?.kind).toBe("image");
    expect(fakeTransport.sentAttachments[0]?.body.toString()).toBe(
      bytes.toString(),
    );

    await client.close();
    await server.close();
  });

  it("refuses to send a DM attachment to an asker who isn't the participant and isn't an organiser, even with the real message id", async () => {
    const { messageId } = await insertMessageWithAttachment({
      chatId: priya,
      isGroup: false,
      senderJid: priya,
      fileBytes: Buffer.from("private attachment bytes"),
    });
    const fakeTransport: FakeTransport = createFakeTransport();
    await fakeTransport.start();

    const server = await startArchiveToolServer(
      defaultDeps(
        {
          askerJid: rahul,
          groupJids: new Set([toJid(groupChatId)]),
          roleTierIds: new Set(),
        },
        { whatsapp: fakeTransport, attachmentStore: store },
      ),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "send_attachment",
      arguments: { messageId },
    });
    expect(textOf(result)).toContain("can't retrieve");
    expect(fakeTransport.sentAttachments).toHaveLength(0);

    await client.close();
    await server.close();
  });

  it("degrades honestly when whatsapp is null (capability not available)", async () => {
    const { messageId } = await insertMessageWithAttachment({
      chatId: groupChatId,
      isGroup: true,
      senderJid: priya,
      fileBytes: Buffer.from("bytes"),
    });

    const server = await startArchiveToolServer(
      defaultDeps(
        {
          askerJid: rahul,
          groupJids: new Set([toJid(groupChatId)]),
          roleTierIds: new Set(),
        },
        { whatsapp: null },
      ),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "send_attachment",
      arguments: { messageId },
    });
    expect(textOf(result)).toContain("isn't available");

    await client.close();
    await server.close();
  });

  it("degrades honestly for a message with no attachment at all", async () => {
    const [row] = await handle.db
      .insert(messages)
      .values({
        chatId: groupChatId,
        senderJid: rahul,
        isGroup: true,
        body: "just text, no attachment",
        kind: "text",
        sentAt: new Date(),
        sourceVendor: "test",
      })
      .returning({ id: messages.id });
    if (!row) throw new Error("fixture message insert returned no row");
    const fakeTransport: FakeTransport = createFakeTransport();
    await fakeTransport.start();

    const server = await startArchiveToolServer(
      defaultDeps(
        {
          askerJid: rahul,
          groupJids: new Set([toJid(groupChatId)]),
          roleTierIds: new Set(),
        },
        { whatsapp: fakeTransport, attachmentStore: store },
      ),
    );
    const client = await connectClient(server.url);
    const result = await client.callTool({
      name: "send_attachment",
      arguments: { messageId: row.id },
    });
    expect(textOf(result)).toContain("can't retrieve");

    await client.close();
    await server.close();
  });
});
