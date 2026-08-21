/**
 * Proves `roster` over the wire — a real MCP client, a real HTTP server
 * (`startRosterToolServer`), and a real Postgres. No entitlement gate exists
 * to prove here (the tool is universal, no capability check — see the
 * server's own header comment); what a live test needs to prove is the
 * target-resolution order (group label, then role-tier slug-or-name) and
 * that an ambiguous or unknown target is refused rather than guessed at.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  chapterGroups,
  contacts,
  directoryProfiles,
  groupParticipants,
  organizations,
  roleGrants,
  roleTiers,
} from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../../transport/jid.js";
import { startRosterToolServer, type RosterToolServerHandle } from "./server.js";

const testLog = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;

const priya = toJid("919876500181@s.whatsapp.net");
const rahul = toJid("919876500182@s.whatsapp.net");
const ananya = toJid("919876500183@s.whatsapp.net");
const coreGroupJid = toJid("120363000000000181@g.us");

const ORG_SLUG = `roster-server-live-${randomUUID().slice(0, 8)}`;
let organizationId: string;
let coreTierId: string;

async function connectClient(url: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport as unknown as Parameters<typeof client.connect>[0]);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  return (content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);

  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }, { jid: ananya }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Roster Server Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db.insert(directoryProfiles).values([
    {
      organizationId,
      contactJid: priya,
      displayName: "Priya Nair",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: rahul,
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

  await handle.db.insert(chapterGroups).values({
    organizationId,
    jid: coreGroupJid,
    label: "Core Group",
  });

  await handle.db.insert(groupParticipants).values([
    { groupJid: coreGroupJid, contactJid: priya, isAdmin: true },
    { groupJid: coreGroupJid, contactJid: rahul, isAdmin: false },
  ]);

  const [tier] = await handle.db
    .insert(roleTiers)
    .values({ organizationId, slug: "core", name: "Core Member", rank: 30 })
    .returning({ id: roleTiers.id });
  if (!tier) throw new Error("fixture role tier insert returned no row");
  coreTierId = tier.id;

  await handle.db.insert(roleGrants).values({
    organizationId,
    contactJid: ananya,
    roleTierId: coreTierId,
    reason: "fixture",
  });
});

afterAll(async () => {
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db
    .delete(groupParticipants)
    .where(inArray(groupParticipants.contactJid, [priya, rahul]));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [priya, rahul, ananya]));
  await handle.close();
});

describe("startRosterToolServer (live)", () => {
  let server: RosterToolServerHandle;
  let client: Client;

  beforeAll(async () => {
    server = await startRosterToolServer({
      db: handle.db,
      organizationId,
      log: testLog,
    });
    client = await connectClient(server.url);
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it("counts a configured group's current members, by exact label", async () => {
    const result = await client.callTool({
      name: "roster",
      arguments: { target: "Core Group", mode: "count" },
    });
    expect(textOf(result)).toContain("2 people are currently in");
  });

  it("lists a configured group's current members by name", async () => {
    const result = await client.callTool({
      name: "roster",
      arguments: { target: "Core Group", mode: "list" },
    });
    const text = textOf(result);
    expect(text).toContain("Priya Nair");
    expect(text).toContain("Rahul Iyer");
    expect(text).not.toContain("Ananya Rao");
  });

  it("falls through to a role tier when the target doesn't match any group, by slug", async () => {
    const result = await client.callTool({
      name: "roster",
      arguments: { target: "core", mode: "count" },
    });
    expect(textOf(result)).toContain('1 people currently hold the "Core Member" role');
  });

  it("also matches a role tier by its name, not only its slug", async () => {
    const result = await client.callTool({
      name: "roster",
      arguments: { target: "Core Member", mode: "list" },
    });
    const text = textOf(result);
    expect(text).toContain("Ananya Rao");
  });

  it("refuses to guess when the target matches neither a group nor a role tier", async () => {
    const result = await client.callTool({
      name: "roster",
      arguments: { target: `nonexistent-${randomUUID()}` },
    });
    expect(textOf(result)).toContain("Nothing called");
  });
});
