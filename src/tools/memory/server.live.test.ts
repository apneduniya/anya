/**
 * Proves the actual safety property behind exposing `/forget` and
 * `/whatdoyouknow` as real, model-callable tools: that a real MCP client —
 * standing in for what a session actually does — cannot make either tool
 * act on anyone but the `callerJid` the server was started with, because
 * there is no parameter through which to try. Talks to a real HTTP server
 * (the actual `startMemoryToolServer`) and a real Postgres, not a mock of
 * either — the whole point is proving the wire protocol and the DB queries
 * compose correctly, not just that the pure logic typechecks.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import { createLogger } from "../../lib/logger.js";
import {
  contacts,
  directoryProfiles,
  memories,
  messages,
  organizations,
  scopeGrants,
} from "../../db/schema.js";
import { getOwnRecord, insertMemory } from "../../memory/repository.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import {
  startMemoryToolServer,
  type MemoryToolServerHandle,
} from "./server.js";

const config = loadConfig();
let handle: DbHandle;

const priya = toJid("919876500094@s.whatsapp.net");
const rahul = toJid("919876500095@s.whatsapp.net");
// Shares "Rahul Iyer" as a display name with `rahul` — the real, seeded
// ambiguity plan 0006 D10's multi-target test needs (never a stubbed count).
const rahulNamesake = toJid("919876500096@s.whatsapp.net");
// A uniquely-named third contact — the real success case among D10's three
// target outcomes (one success, one ambiguous, one not-found).
const ananya = toJid("919876500097@s.whatsapp.net");
const chatId = "120363000000000094@g.us";
let sourceMessageId: string;
let organizationId: string;
const ORG_SLUG = "memory-server-live-fixture";

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([
      { jid: priya },
      { jid: rahul },
      { jid: rahulNamesake },
      { jid: ananya },
    ])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Memory Server Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db.insert(directoryProfiles).values([
    {
      organizationId,
      contactJid: rahul,
      displayName: "Rahul Iyer",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: rahulNamesake,
      displayName: "Rahul Iyer",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: ananya,
      displayName: "Ananya Rao",
      sourceSystem: "test",
    },
  ]);

  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid: priya,
      isGroup: true,
      body: "fixture for memory/server.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  sourceMessageId = row.id;
});

afterAll(async () => {
  await handle.db.delete(scopeGrants).where(
    inArray(
      scopeGrants.resourceId,
      await handle.db
        .select({ id: memories.id })
        .from(memories)
        .where(inArray(memories.subjectJid, [priya, rahul, rahulNamesake]))
        .then((rows) => rows.map((r) => r.id)),
    ),
  );
  await handle.db
    .delete(memories)
    .where(inArray(memories.subjectJid, [priya, rahul, rahulNamesake]));
  await handle.db.delete(messages).where(eq(messages.chatId, chatId));
  // `directory_profiles` cascades from `organizations`.
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db
    .delete(contacts)
    .where(inArray(contacts.jid, [priya, rahul, rahulNamesake, ananya]));
  await handle.close();
});

async function connectClient(url: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  // Same upstream `exactOptionalPropertyTypes` friction as `server.ts`'s
  // own connect call — the SDK's `Transport` interface and this concrete
  // class's property types don't quite line up under this project's
  // strict setting, unrelated to anything being tested here.
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return client;
}

describe("startMemoryToolServer (live)", () => {
  let server: MemoryToolServerHandle;
  let client: Client;

  it("starts, and whatdoyouknow reports what was inserted for THIS caller", async () => {
    server = await startMemoryToolServer({
      db: handle.db,
      callerJid: priya,
      asker: askerFor(priya),
      organizationId: null,
      turn: { kind: "dm", peerJid: priya },
      hasShareCapability: false,
      hasRapportCapability: false,
      log: createLogger({ level: "silent", pretty: false }),
    });
    client = await connectClient(server.url);

    const content = `live server test fact ${randomUUID()}`;
    await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "group",
      scopeGroupJid: toJid(chatId),
      kind: "fact",
      content,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const result = await client.callTool({
      name: "whatdoyouknow",
      arguments: {},
    });
    const text = (result.content as Array<{ type: string; text?: string }>)
      .map((c) => c.text ?? "")
      .join("\n");
    expect(text).toContain(content);
  });

  it("forget tombstones the caller's own memory when given its id", async () => {
    const row = await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "group",
      scopeGroupJid: toJid(chatId),
      kind: "fact",
      content: `to be forgotten ${randomUUID()}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const result = await client.callTool({
      name: "forget",
      arguments: { memoryId: row.id, reason: "test cleanup" },
    });
    const text = (result.content as Array<{ type: string; text?: string }>)
      .map((c) => c.text ?? "")
      .join("\n");
    expect(text).toContain("forgotten");

    const stillVisible = await client.callTool({
      name: "whatdoyouknow",
      arguments: {},
    });
    const stillText = (
      stillVisible.content as Array<{ type: string; text?: string }>
    )
      .map((c) => c.text ?? "")
      .join("\n");
    expect(stillText).not.toContain(row.content);
  });

  it("has no parameter through which a caller-jid could be supplied at all — the forget schema only accepts memoryId and reason", async () => {
    const tools = await client.listTools();
    const forgetTool = tools.tools.find((t) => t.name === "forget");
    expect(forgetTool).toBeDefined();
    const properties = Object.keys(
      (forgetTool?.inputSchema.properties ?? {}) as Record<string, unknown>,
    );
    expect(properties.sort()).toEqual(["memoryId", "reason"]);
  });

  it("a server started for a DIFFERENT caller cannot see or forget rahul's memories through priya's server, and vice versa", async () => {
    const rahulRow = await insertMemory(handle.db, {
      subjectJid: rahul,
      scope: "group",
      scopeGroupJid: toJid(chatId),
      kind: "fact",
      content: `rahul's own fact ${randomUUID()}`,
      sourceMessageId,
      authoredByJid: rahul,
      observedAt: new Date(),
    });

    // priya's own server/client from the earlier tests — asking it for
    // "whatdoyouknow" must never surface rahul's fact, and "forget" against
    // rahul's memory id (even though it's a real, valid id) must no-op.
    const priyaView = await client.callTool({
      name: "whatdoyouknow",
      arguments: {},
    });
    const priyaText = (
      priyaView.content as Array<{ type: string; text?: string }>
    )
      .map((c) => c.text ?? "")
      .join("\n");
    expect(priyaText).not.toContain(rahulRow.content);

    const attempt = await client.callTool({
      name: "forget",
      arguments: {
        memoryId: rahulRow.id,
        reason: "attempted cross-account forget",
      },
    });
    const attemptText = (
      attempt.content as Array<{ type: string; text?: string }>
    )
      .map((c) => c.text ?? "")
      .join("\n");
    expect(attemptText).toContain("couldn't find");

    // Rahul's fact must still be intact, unaffected by priya's server ever
    // being asked to touch it.
    const rahulServer = await startMemoryToolServer({
      db: handle.db,
      callerJid: rahul,
      asker: askerFor(rahul),
      organizationId: null,
      turn: { kind: "dm", peerJid: rahul },
      hasShareCapability: false,
      hasRapportCapability: false,
      log: createLogger({ level: "silent", pretty: false }),
    });
    const rahulClient = await connectClient(rahulServer.url);
    const rahulView = await rahulClient.callTool({
      name: "whatdoyouknow",
      arguments: {},
    });
    const rahulText = (
      rahulView.content as Array<{ type: string; text?: string }>
    )
      .map((c) => c.text ?? "")
      .join("\n");
    expect(rahulText).toContain(rahulRow.content);
    await rahulClient.close();
    await rahulServer.close();
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
  });
});

/** The `share` tool needs an `Asker`; these two tests exercise `whatdoyouknow`
 * and `forget`, neither of which reads it. Empty sets are the honest value: no
 * group memberships and no role tiers, so no grant could reach anything. */
function askerFor(jid: Jid) {
  return {
    jid,
    isOrganiser: false,
    groupJids: new Set<Jid>(),
    roleTierIds: new Set<string>(),
  };
}

describe("whatdoyouknow in a group is room-filtered, not withheld (P0)", () => {
  it("shows this group's rows, hides private ones, and says how many it withheld", async () => {
    const groupJid = toJid("120363000000000201@g.us");

    const privateRow = await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "private",
      scopeGroupJid: null,
      kind: "preference",
      content: `vegetarian, avoids dairy ${randomUUID().slice(0, 8)}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });
    const groupRow = await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "group",
      scopeGroupJid: groupJid,
      kind: "fact",
      content: `handling the venue booking ${randomUUID().slice(0, 8)}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const inGroup = await getOwnRecord(handle.db, priya, {
      kind: "group",
      groupJid,
      configured: true,
    });
    const ids = inGroup.rows.map((r) => r.id);

    // This is the exact leak that made the tool DM-only: asked in a group,
    // `getOwnRecord` printed a member's private preferences to everyone.
    expect(ids).toContain(groupRow.id);
    expect(ids).not.toContain(privateRow.id);
    expect(inGroup.hiddenHereCount).toBeGreaterThanOrEqual(1);

    // ...and the same person in their own DM still sees everything, because the
    // record is theirs and a DM is the narrowest room.
    const inDm = await getOwnRecord(handle.db, priya);
    const dmIds = inDm.rows.map((r) => r.id);
    expect(dmIds).toContain(privateRow.id);
    expect(dmIds).toContain(groupRow.id);
    expect(inDm.hiddenHereCount).toBe(0);
  });

  it("counts no sibling group's rows, which would disclose another room's activity", async () => {
    const here = toJid("120363000000000202@g.us");
    const elsewhere = toJid("120363000000000203@g.us");
    await insertMemory(handle.db, {
      subjectJid: rahul,
      scope: "group",
      scopeGroupJid: elsewhere,
      kind: "fact",
      content: `ran the design jam ${randomUUID().slice(0, 8)}`,
      sourceMessageId,
      authoredByJid: rahul,
      observedAt: new Date(),
    });

    // Saying "and 1 more" in `here` would tell this room that Rahul has records
    // in a room it cannot see — the same disclosure `countRoomBlocked` refuses.
    const record = await getOwnRecord(handle.db, rahul, {
      kind: "group",
      groupJid: here,
      configured: true,
    });
    expect(record.rows).toHaveLength(0);
    expect(record.hiddenHereCount).toBe(0);
  });
});

describe("share (multi-target, plan 0006 D10)", () => {
  it("resolves each target independently — one success, one ambiguous, one not-found in a single call", async () => {
    const row = await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `multi-share fixture ${randomUUID()}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const server = await startMemoryToolServer({
      db: handle.db,
      callerJid: priya,
      asker: askerFor(priya),
      organizationId,
      turn: { kind: "dm", peerJid: priya },
      hasShareCapability: true,
      hasRapportCapability: false,
      log: createLogger({ level: "silent", pretty: false }),
    });
    const client = await connectClient(server.url);

    const result = await client.callTool({
      name: "share",
      arguments: {
        memoryId: row.id,
        targets: [
          { kind: "person", name: "Ananya Rao" }, // unique — succeeds
          { kind: "person", name: "Rahul Iyer" }, // two contacts share this name — ambiguous
          { kind: "person", name: "Nobody Here" }, // matches nothing
        ],
        reason: "test: multi-target share",
      },
    });
    const text = (result.content as Array<{ type: string; text?: string }>)
      .map((c) => c.text ?? "")
      .join("\n");

    expect(text).toContain("Done — that person can see that one now.");
    expect(text).toContain("More than one match");
    expect(text).toContain("couldn't find anyone or anything by that name");

    const grants = await handle.db
      .select({ subjectJid: scopeGrants.subjectPersonJid })
      .from(scopeGrants)
      .where(eq(scopeGrants.resourceId, row.id));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.subjectJid).toBe(ananya);

    await client.close();
    await server.close();
  });
});
