/**
 * `create_automation`/`list_automations`/`revoke_automation`, walked through
 * the real MCP server against real Postgres — same reasoning as
 * `tools/connections/server.live.test.ts`.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq, inArray } from "drizzle-orm";
import { textOf } from "../../test-support/mcp-client.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  automations,
  chapterGroups,
  contacts,
  groupParticipants,
  organizations,
} from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { startAutomationsToolServer } from "./server.js";

const testLog = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;

const ORG_SLUG = `automations-gate-${randomUUID().slice(0, 8)}`;
let organizationId: string;

const alice = toJid("919876500401@s.whatsapp.net");
const bob = toJid("919876500402@s.whatsapp.net");
const designGroupJid = toJid("120363000000000401@g.us");

async function startServerAs(
  callerJid: Jid,
  groupJids: ReadonlySet<Jid> = new Set(),
) {
  const server = await startAutomationsToolServer({
    db: handle.db,
    callerJid,
    organizationId,
    groupJids,
    log: testLog,
  });
  const client = new Client({ name: "automations-gate-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return { server, client };
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: alice }, { jid: bob }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Automations Gate Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db
    .insert(chapterGroups)
    .values({ organizationId, jid: designGroupJid, label: "Design" });
  await handle.db
    .insert(groupParticipants)
    .values({ groupJid: designGroupJid, contactJid: alice });
});

afterAll(async () => {
  await handle.db
    .delete(automations)
    .where(eq(automations.organizationId, organizationId));
  await handle.db
    .delete(chapterGroups)
    .where(eq(chapterGroups.organizationId, organizationId));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [alice, bob]));
  await handle.close();
});

describe("create_automation", () => {
  it("creates a schedule automation with a resolved group target", async () => {
    const { client } = await startServerAs(alice, new Set([designGroupJid]));
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Weekly digest",
        trigger: { kind: "schedule", cron: "0 9 * * 1" },
        instructions: "Summarize the week and record it.",
        shareWith: [{ kind: "group", label: "Design" }],
      },
    });
    expect(textOf(result).toLowerCase()).toContain("done");

    const [row] = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Weekly digest"),
        ),
      );
    expect(row?.ownerJid).toBe(alice);
    expect(row?.triggerKind).toBe("schedule");
    expect(row?.shareTargets).toEqual([{ kind: "group", groupJid: designGroupJid }]);
  });

  it("refuses an invalid cron expression, creating nothing", async () => {
    const { client } = await startServerAs(alice);
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Broken cron",
        trigger: { kind: "schedule", cron: "not a cron" },
        instructions: "Do something.",
        shareWith: [],
      },
    });
    expect(textOf(result).toLowerCase()).toContain("valid cron");

    const rows = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Broken cron"),
        ),
      );
    expect(rows).toHaveLength(0);
  });

  it("refuses an unresolvable share target, creating nothing", async () => {
    const { client } = await startServerAs(alice);
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Bad target",
        trigger: { kind: "event", source: "sponsor-inbox" },
        instructions: "Do something.",
        shareWith: [{ kind: "group", label: "Nonexistent Group" }],
      },
    });
    expect(textOf(result).toLowerCase()).toContain("couldn't find a group");

    const rows = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Bad target"),
        ),
      );
    expect(rows).toHaveLength(0);
  });

  it("refuses to share into a group the creator is not a member of", async () => {
    // Bob is not a participant of designGroupJid (only alice was seeded).
    const { client } = await startServerAs(bob, new Set());
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Sneaky share",
        trigger: { kind: "schedule", cron: "0 9 * * 1" },
        instructions: "Do something.",
        shareWith: [{ kind: "group", label: "Design" }],
      },
    });
    expect(textOf(result).toLowerCase()).toContain("not currently a member");

    const rows = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Sneaky share"),
        ),
      );
    expect(rows).toHaveLength(0);
  });

  it("creates an automation with postTo — posting directly into a group", async () => {
    const { client } = await startServerAs(alice, new Set([designGroupJid]));
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Group announcer",
        trigger: { kind: "schedule", cron: "0 9 * * 1" },
        instructions: "Post the weekly reminder to the group.",
        shareWith: [],
        postTo: { label: "Design" },
      },
    });
    expect(textOf(result).toLowerCase()).toContain("done");

    const [row] = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Group announcer"),
        ),
      );
    expect(row?.postTarget).toEqual({ groupJid: designGroupJid });
  });

  it("refuses postTo into a group the creator is not a member of, creating nothing", async () => {
    const { client } = await startServerAs(bob, new Set());
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Sneaky post",
        trigger: { kind: "schedule", cron: "0 9 * * 1" },
        instructions: "Do something.",
        shareWith: [],
        postTo: { label: "Design" },
      },
    });
    expect(textOf(result).toLowerCase()).toContain("not currently a member");

    const rows = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Sneaky post"),
        ),
      );
    expect(rows).toHaveLength(0);
  });

  it("allows an empty shareWith — private to the owner only", async () => {
    const { client } = await startServerAs(bob);
    const result = await client.callTool({
      name: "create_automation",
      arguments: {
        label: "Personal reminder",
        trigger: { kind: "schedule", cron: "0 8 * * *" },
        instructions: "Remind me daily.",
        shareWith: [],
      },
    });
    expect(textOf(result).toLowerCase()).toContain("done");
    const [row] = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Personal reminder"),
        ),
      );
    expect(row?.shareTargets).toEqual([]);
  });
});

describe("list_automations", () => {
  it("shows only the caller's own automations", async () => {
    const asAlice = await startServerAs(alice);
    const aliceResult = await asAlice.client.callTool({
      name: "list_automations",
      arguments: {},
    });
    expect(textOf(aliceResult)).toContain("Weekly digest");
    expect(textOf(aliceResult)).not.toContain("Personal reminder");

    const asBob = await startServerAs(bob);
    const bobResult = await asBob.client.callTool({
      name: "list_automations",
      arguments: {},
    });
    expect(textOf(bobResult)).toContain("Personal reminder");
    expect(textOf(bobResult)).not.toContain("Weekly digest");
  });
});

describe("revoke_automation", () => {
  it("revokes the caller's own automation", async () => {
    const asBob = await startServerAs(bob);
    const [row] = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Personal reminder"),
        ),
      );
    if (!row) throw new Error("expected the personal reminder automation to exist");

    const result = await asBob.client.callTool({
      name: "revoke_automation",
      arguments: { automationId: row.id },
    });
    expect(textOf(result).toLowerCase()).toContain("revoked");

    const [after] = await handle.db
      .select()
      .from(automations)
      .where(eq(automations.id, row.id));
    expect(after?.revokedAt).not.toBeNull();
  });

  it("refuses to revoke someone else's automation", async () => {
    const [row] = await handle.db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.organizationId, organizationId),
          eq(automations.label, "Weekly digest"),
        ),
      );
    if (!row) throw new Error("expected the weekly digest automation to exist");

    const asBob = await startServerAs(bob);
    const result = await asBob.client.callTool({
      name: "revoke_automation",
      arguments: { automationId: row.id },
    });
    expect(textOf(result).toLowerCase()).toContain("couldn't find an active automation");

    const [after] = await handle.db
      .select()
      .from(automations)
      .where(eq(automations.id, row.id));
    expect(after?.revokedAt).toBeNull();
  });
});
