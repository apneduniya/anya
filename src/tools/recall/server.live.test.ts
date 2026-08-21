/**
 * Proves the actual wire protocol behind `recall` — a real MCP client, a
 * real HTTP server (`startRecallToolServer`), and a real Postgres, not a
 * mock of any of these. Two things only a live test over the wire can prove:
 *
 * 1. `about: "me"`'s own-record path is the same safety property
 *    `tools/memory/server.live.test.ts` used to prove through the now-
 *    removed `whatdoyouknow` tool — a caller can only ever reach their own
 *    record through this parameter, never someone else's, because there is
 *    no parameter through which to name a different subject as "me".
 * 2. The fan-out itself: one `query` call actually reaches memory, chat
 *    archive, and workspace content together, each still gated by the same
 *    entitlement checks those three already enforce independently (proven
 *    in their own live suites) — this file only proves `recall` composes
 *    them, not that any one of them is correct in isolation.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  contacts,
  directoryProfiles,
  memories,
  messages,
  organizations,
  scopeGrants,
} from "../../db/schema.js";
import { insertMemory } from "../../memory/repository.js";
import { createLogger } from "../../lib/logger.js";
import type { Asker } from "../../scope/types.js";
import { ambientWorkspaceScope } from "../../workspace/scope.js";
import { openWorkspaceStore } from "../../workspace/store.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { startRecallToolServer, type RecallToolServerHandle } from "./server.js";

const testLog = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;
let workspaceBaseDir: string;
const WORKSPACE_QUOTA_BYTES = 1024 * 1024;

const priya = toJid("919876500171@s.whatsapp.net");
const rahul = toJid("919876500172@s.whatsapp.net");
// A messy, real-shaped display name — auto-imported push names in real
// chapter data carry course/branch text like this, which is exactly what
// broke the old exact-match-only resolver.
const kavya = toJid("919876500174@s.whatsapp.net");
// Two people sharing a first name — the real ambiguity the loose resolver's
// own multi-match refusal needs (never a stubbed count). Deliberately not
// reusing `rahul`/"Rahul Iyer": that pair is the *unique*-match fixture
// elsewhere in this file, and colliding the two would confound both tests.
const meera = toJid("919876500175@s.whatsapp.net");
const meeraNamesake = toJid("919876500176@s.whatsapp.net");
const chatId = "120363000000000171@g.us";
let sourceMessageId: string;
let organizationId: string;
const ORG_SLUG = `recall-server-live-${randomUUID().slice(0, 8)}`;

function asker(jid: Jid, overrides: Partial<Omit<Asker, "jid">> = {}): Asker {
  return {
    jid,
    isOrganiser: overrides.isOrganiser ?? false,
    groupJids: overrides.groupJids ?? new Set<Jid>(),
    roleTierIds: overrides.roleTierIds ?? new Set<string>(),
  };
}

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
  workspaceBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-recall-server-live-"));

  await handle.db
    .insert(contacts)
    .values([
      { jid: priya },
      { jid: rahul },
      { jid: kavya },
      { jid: meera },
      { jid: meeraNamesake },
    ])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Recall Server Live Fixture" })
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
      contactJid: kavya,
      displayName: "Kavya Suresh Design Lead TIU",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: meera,
      displayName: "Meera Pillai",
      sourceSystem: "test",
    },
    {
      organizationId,
      contactJid: meeraNamesake,
      displayName: "Meera Krishnan",
      sourceSystem: "test",
    },
  ]);

  const [row] = await handle.db
    .insert(messages)
    .values({
      chatId,
      senderJid: priya,
      isGroup: true,
      body: "fixture for recall/server.live.test",
      kind: "text",
      sentAt: new Date(),
      sourceVendor: "test",
    })
    .returning({ id: messages.id });
  if (!row) throw new Error("fixture message insert returned no row");
  sourceMessageId = row.id;

  // A message in priya's own DM with Anya — visible to a search she runs
  // herself, same as `archive/repository.ts`'s own `visibilityFor` reasoning
  // (a DM's `chatId` is the participant's own jid).
  await handle.db.insert(messages).values({
    chatId: priya,
    senderJid: priya,
    isGroup: false,
    body: "remind me about the rooftop stargazing meetup logistics",
    kind: "text",
    sentAt: new Date(),
    sourceVendor: "test",
  });
});

afterAll(async () => {
  await handle.db.delete(scopeGrants).where(
    inArray(
      scopeGrants.resourceId,
      await handle.db
        .select({ id: memories.id })
        .from(memories)
        .where(inArray(memories.subjectJid, [priya, rahul, kavya, meera, meeraNamesake]))
        .then((rows) => rows.map((r) => r.id)),
    ),
  );
  await handle.db
    .delete(memories)
    .where(inArray(memories.subjectJid, [priya, rahul, kavya, meera, meeraNamesake]));
  await handle.db.delete(messages).where(inArray(messages.chatId, [chatId, priya]));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db
    .delete(contacts)
    .where(inArray(contacts.jid, [priya, rahul, kavya, meera, meeraNamesake]));
  await fs.rm(workspaceBaseDir, { recursive: true, force: true });
  await handle.close();
});

describe("startRecallToolServer (live)", () => {
  let server: RecallToolServerHandle;
  let client: Client;

  beforeAll(async () => {
    server = await startRecallToolServer({
      db: handle.db,
      callerJid: priya,
      asker: asker(priya),
      organizationId,
      turn: { kind: "dm", peerJid: priya },
      hasRapportCapability: false,
      hasChatHistoryCapability: true,
      workspaceBaseDir,
      workspaceQuotaBytes: WORKSPACE_QUOTA_BYTES,
      embedder: null,
      log: testLog,
    });
    client = await connectClient(server.url);
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it("about: 'me' reaches the caller's own record, never a different subject — there is no parameter through which to try", async () => {
    const row = await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `owns the badge printer, fixture ${randomUUID().slice(0, 8)}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const result = await client.callTool({
      name: "recall",
      arguments: { about: "me" },
    });
    const text = textOf(result);
    expect(text).toContain("badge printer");
    expect(text).toContain(row.id); // own-record ids are for the caller's own later tool calls

    // Rahul's own name is never a self-referent for priya's server, so
    // asking "about" him must go through the third-party path, not hers.
    const rahulRow = await insertMemory(handle.db, {
      subjectJid: rahul,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `rahul's own private fixture fact ${randomUUID().slice(0, 8)}`,
      sourceMessageId,
      authoredByJid: rahul,
      observedAt: new Date(),
    });
    const aboutRahul = await client.callTool({
      name: "recall",
      arguments: { about: "Rahul Iyer" },
    });
    const rahulText = textOf(aboutRahul);
    // Private, unshared — priya's own server must not surface it.
    expect(rahulText).not.toContain("rahul's own private fixture fact");
    void rahulRow;
  });

  it("about: a first name alone resolves against a messy, real-shaped display name — the loose resolver's whole reason to exist", async () => {
    // Priya isn't entitled to see a stranger's private memory (correct, and
    // tested elsewhere) — this test only proves the *resolver* found the
    // right person from a bare first name, not memory visibility rules.
    const result = await client.callTool({
      name: "recall",
      arguments: { about: "Kavya" },
    });
    const text = textOf(result);
    expect(text).toContain("Kavya Suresh Design Lead TIU");
    expect(text).not.toContain("No one named");
  });

  it("about: a shared first name refuses to guess and names the real candidates", async () => {
    const result = await client.callTool({
      name: "recall",
      arguments: { about: "Meera" },
    });
    const text = textOf(result);
    expect(text).toContain("Meera Pillai");
    expect(text).toContain("Meera Krishnan");
    expect(text).toContain("won't guess");
  });

  it("about: a name matching nobody at all still reports honestly, never fabricating a person", async () => {
    const result = await client.callTool({
      name: "recall",
      arguments: { about: `Nonexistent-${randomUUID().slice(0, 8)}` },
    });
    const text = textOf(result);
    expect(text).toContain("No one named");
  });

  it("fans out a single query across memory, chat history, and workspace files together", async () => {
    await insertMemory(handle.db, {
      subjectJid: priya,
      scope: "private",
      scopeGroupJid: null,
      kind: "fact",
      content: `stargazing meetup needs a telescope borrowed from the astronomy club ${randomUUID().slice(0, 6)}`,
      sourceMessageId,
      authoredByJid: priya,
      observedAt: new Date(),
    });

    const scope = ambientWorkspaceScope({ kind: "dm", peerJid: priya });
    const store = openWorkspaceStore(workspaceBaseDir, WORKSPACE_QUOTA_BYTES, scope);
    await store.put(
      "notes.txt",
      Buffer.from("stargazing meetup checklist: telescope, blankets, thermos"),
    );

    const result = await client.callTool({
      name: "recall",
      arguments: { query: "stargazing" },
    });
    const text = textOf(result);

    expect(text).toContain("From memory:");
    expect(text).toContain("telescope borrowed from the astronomy club");
    expect(text).toContain("From chat history:");
    expect(text).toContain("rooftop stargazing meetup logistics");
    expect(text).toContain("From files in this workspace:");
    expect(text).toContain("notes.txt");
  });

  it("reports plainly, never hallucinating a hit, when nothing real matches", async () => {
    const result = await client.callTool({
      name: "recall",
      arguments: { query: `nonexistent-topic-${randomUUID()}` },
    });
    const text = textOf(result);
    expect(text).toContain("Nothing matching that was found");
  });

  it("requires at least one of query/about", async () => {
    const result = await client.callTool({ name: "recall", arguments: {} });
    const text = textOf(result);
    expect(text).toContain("needs at least one");
  });
});

describe("startRecallToolServer (live) — chat history gated by capability", () => {
  it("omits chat-history results entirely when the caller lacks ask_chat_history, even for a matching query", async () => {
    const gatedServer = await startRecallToolServer({
      db: handle.db,
      callerJid: priya,
      asker: asker(priya),
      organizationId,
      turn: { kind: "dm", peerJid: priya },
      hasRapportCapability: false,
      hasChatHistoryCapability: false,
      workspaceBaseDir,
      workspaceQuotaBytes: WORKSPACE_QUOTA_BYTES,
      embedder: null,
      log: testLog,
    });
    const gatedClient = await connectClient(gatedServer.url);

    const result = await gatedClient.callTool({
      name: "recall",
      arguments: { query: "stargazing" },
    });
    const text = textOf(result);
    expect(text).not.toContain("From chat history:");
    expect(text).not.toContain("rooftop stargazing meetup logistics");

    await gatedClient.close();
    await gatedServer.close();
  });
});
