/**
 * `create_document` — the one tool an automation firing can call — walked
 * through the real MCP server against real Postgres.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import { contacts, memories, messages } from "../../db/schema.js";
import { ANYA_CONTACT_JID } from "../../transport/repository.js";
import { toJid } from "../../transport/jid.js";
import { startAutomationOutputServer } from "./output-server.js";

const config = loadConfig();
let handle: DbHandle;

const owner = toJid("919876500501@s.whatsapp.net");
let sourceMessageId: string;

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: owner }, { jid: ANYA_CONTACT_JID }])
    .onConflictDoNothing({ target: contacts.jid });

  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId: owner,
      senderJid: owner,
      isGroup: false,
      body: "[automation: test] fixture trigger",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "automation",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  sourceMessageId = row.id;
});

afterAll(async () => {
  await handle.db.delete(memories).where(eq(memories.subjectJid, owner));
  await handle.db.delete(messages).where(eq(messages.chatId, owner));
  await handle.db.delete(contacts).where(eq(contacts.jid, owner));
  await handle.close();
});

describe("create_document", () => {
  it("writes a private memory attributed to Anya, traced to the firing's trigger", async () => {
    const createdMemoryIds: string[] = [];
    const server = await startAutomationOutputServer({
      db: handle.db,
      ownerJid: owner,
      sourceMessageId,
      clock: () => new Date(),
      createdMemoryIds,
    });
    const client = new Client({ name: "automation-output-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url));
    await client.connect(
      transport as unknown as Parameters<typeof client.connect>[0],
    );

    const token = randomUUID().slice(0, 8);
    const result = await client.callTool({
      name: "create_document",
      arguments: { content: `test content ${token}`, title: "Test Doc" },
    });
    const text = Array.isArray(result.content)
      ? result.content
          .map((p) => (typeof p === "object" && p && "text" in p ? String(p.text) : ""))
          .join("")
      : "";
    expect(text.toLowerCase()).toContain("recorded");
    expect(createdMemoryIds).toHaveLength(1);

    const [row] = await handle.db
      .select()
      .from(memories)
      .where(eq(memories.id, createdMemoryIds[0] as string));
    expect(row?.subjectJid).toBe(owner);
    expect(row?.authoredByJid).toBe(ANYA_CONTACT_JID);
    expect(row?.scope).toBe("private");
    expect(row?.scopeGroupJid).toBeNull();
    expect(row?.sourceMessageId).toBe(sourceMessageId);
    expect(row?.content).toContain(token);
    expect(row?.content).toContain("Test Doc");

    await client.close();
    await server.close();
  });

  it("accumulates multiple documents from one firing into the same array", async () => {
    const createdMemoryIds: string[] = [];
    const server = await startAutomationOutputServer({
      db: handle.db,
      ownerJid: owner,
      sourceMessageId,
      clock: () => new Date(),
      createdMemoryIds,
    });
    const client = new Client({ name: "automation-output-test-2", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url));
    await client.connect(
      transport as unknown as Parameters<typeof client.connect>[0],
    );

    await client.callTool({ name: "create_document", arguments: { content: "first" } });
    await client.callTool({ name: "create_document", arguments: { content: "second" } });
    expect(createdMemoryIds).toHaveLength(2);

    await client.close();
    await server.close();
  });
});
