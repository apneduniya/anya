/**
 * `connect_app`/`list_connections`/`set_connection_scope`/`revoke_connection`,
 * walked through the real MCP server against real Postgres — same reasoning
 * as `tools/roles/server.live.test.ts`: a unit test against the repository
 * functions alone says nothing about whether the server actually wires them
 * together correctly (authorization checks, the connect-link rollback path).
 *
 * Pipedream itself is faked (`mintPipedreamToken`/`createConnectToken` are
 * injected — see `server.ts`'s own header on why), so this needs no real
 * account and makes no network calls; only the database is real.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  chapterGroups,
  contacts,
  groupParticipants,
  organizations,
  pipedreamConnectionScopes,
  pipedreamConnections,
} from "../../db/schema.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { startConnectionsToolServer } from "./server.js";

const config = loadConfig();
let handle: DbHandle;

const ORG_SLUG = `connections-gate-${randomUUID().slice(0, 8)}`;
let organizationId: string;

const alice = toJid("919876500301@s.whatsapp.net");
const bob = toJid("919876500302@s.whatsapp.net");
const designGroupJid = toJid("120363000000000301@g.us");

const pipedreamConfig = {
  clientId: "fake-client-id",
  clientSecret: "fake-client-secret",
  projectId: "proj_fake",
  environment: "development" as const,
};

function fakeWhatsapp() {
  const sent: { jid: Jid; text: string }[] = [];
  return {
    sent,
    send: async (jid: Jid, text: string) => {
      sent.push({ jid, text });
      return { providerMessageId: null };
    },
  };
}

function fakeCreateConnectToken(link = "https://pipedream.com/_static/connect.html?token=ctok_fake") {
  return async () => ({
    token: "ctok_fake",
    expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000),
    connectLinkUrl: link,
  });
}

async function startServerAs(
  callerJid: Jid,
  overrides: {
    groupJids?: ReadonlySet<Jid>;
    whatsapp?: ReturnType<typeof fakeWhatsapp>;
    /** Simulates a turn with no transport at all — kept separate from
     * `whatsapp` (rather than letting callers pass `null` there) so the
     * fake object this helper returns is always concrete, never a type a
     * test has to null-check before reading `.sent`. */
    noTransport?: boolean;
    createConnectToken?: ReturnType<typeof fakeCreateConnectToken>;
    hasManageConnections?: boolean;
  } = {},
) {
  const whatsapp = overrides.whatsapp ?? fakeWhatsapp();
  const server = await startConnectionsToolServer({
    db: handle.db,
    callerJid,
    organizationId,
    groupJids: overrides.groupJids ?? new Set<Jid>(),
    hasManageConnections: overrides.hasManageConnections ?? false,
    pipedream: pipedreamConfig,
    mintPipedreamToken: async () => "fake-token",
    createConnectToken: overrides.createConnectToken ?? fakeCreateConnectToken(),
    whatsapp: overrides.noTransport ? null : whatsapp,
  });
  const client = new Client({ name: "connections-gate-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return { server, client, whatsapp };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("\n");
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values([{ jid: alice }, { jid: bob }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Connections Gate Fixture" })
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
  const connectionRows = await handle.db
    .select({ id: pipedreamConnections.id })
    .from(pipedreamConnections)
    .where(eq(pipedreamConnections.organizationId, organizationId));
  const connectionIds = connectionRows.map((r) => r.id);
  if (connectionIds.length > 0) {
    await handle.db
      .delete(pipedreamConnectionScopes)
      .where(inArray(pipedreamConnectionScopes.connectionId, connectionIds));
  }
  await handle.db
    .delete(pipedreamConnections)
    .where(eq(pipedreamConnections.organizationId, organizationId));
  await handle.db
    .delete(groupParticipants)
    .where(eq(groupParticipants.groupJid, designGroupJid));
  await handle.db
    .delete(chapterGroups)
    .where(eq(chapterGroups.organizationId, organizationId));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [alice, bob]));
  await handle.close();
});

describe("connect_app", () => {
  it("creates a connection, DMs the connector, and never leaks the link to the model", async () => {
    const { client, whatsapp } = await startServerAs(alice);
    const result = await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "notion" },
    });
    const text = textOf(result);
    expect(text).not.toContain("https://");
    expect(text.toLowerCase()).toContain("sent");

    expect(whatsapp.sent).toHaveLength(1);
    expect(whatsapp.sent[0]?.jid).toBe(alice);
    expect(whatsapp.sent[0]?.text).toContain("https://pipedream.com");

    const rows = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "notion"),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.connectorJid).toBe(alice);
  });

  it("never DMs a group, even mid-flow, and rolls back the row if the DM fails", async () => {
    const throwingWhatsapp = {
      sent: [] as { jid: Jid; text: string }[],
      send: async () => {
        throw new Error("simulated: transport disconnected");
      },
    };
    const { client } = await startServerAs(alice, { whatsapp: throwingWhatsapp });
    const before = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "gmail"),
        ),
      );
    expect(before).toHaveLength(0);

    const result = await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "gmail" },
    });
    expect(textOf(result).toLowerCase()).toContain("couldn't");

    const after = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "gmail"),
        ),
      );
    expect(after).toHaveLength(0);
  });

  it("is unavailable, plainly, when this turn has no transport", async () => {
    const { client } = await startServerAs(alice, { noTransport: true });
    const result = await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "slack" },
    });
    expect(textOf(result).toLowerCase()).toContain("isn't available");
  });
});

describe("list_connections", () => {
  it("shows only the caller's own connections, never another person's", async () => {
    const asAlice = await startServerAs(alice);
    await asAlice.client.callTool({
      name: "connect_app",
      arguments: { appSlug: "google_sheets" },
    });

    const asBob = await startServerAs(bob);
    const bobResult = await asBob.client.callTool({
      name: "list_connections",
      arguments: {},
    });
    expect(textOf(bobResult)).not.toContain("google_sheets");

    const aliceResult = await asAlice.client.callTool({
      name: "list_connections",
      arguments: {},
    });
    expect(textOf(aliceResult)).toContain("google_sheets");
  });
});

describe("set_connection_scope", () => {
  it("widens to a group the owner is currently in", async () => {
    const { client } = await startServerAs(alice, {
      groupJids: new Set([designGroupJid]),
    });
    const connected = await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "github" },
    });
    void connected;
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "github"),
          eq(pipedreamConnections.connectorJid, alice),
        ),
      );
    if (!connection) throw new Error("expected the github connection to exist");

    const result = await client.callTool({
      name: "set_connection_scope",
      arguments: {
        connectionId: connection.id,
        target: { kind: "classification", classification: "read" },
        scope: { kind: "group", label: "Design" },
        reason: "let the group read it",
      },
    });
    expect(textOf(result).toLowerCase()).toContain("done");

    const scopeRows = await handle.db
      .select()
      .from(pipedreamConnectionScopes)
      .where(eq(pipedreamConnectionScopes.connectionId, connection.id));
    expect(scopeRows).toHaveLength(1);
    expect(scopeRows[0]?.scope).toBe(`group:${designGroupJid}`);
  });

  it("refuses to widen to a group the owner is not currently in", async () => {
    // Bob is not a participant of designGroupJid (only alice was seeded).
    const { client } = await startServerAs(bob, { groupJids: new Set<Jid>() });
    const connected = await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "linear" },
    });
    void connected;
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "linear"),
          eq(pipedreamConnections.connectorJid, bob),
        ),
      );
    if (!connection) throw new Error("expected the linear connection to exist");

    const result = await client.callTool({
      name: "set_connection_scope",
      arguments: {
        connectionId: connection.id,
        target: { kind: "classification", classification: "read" },
        scope: { kind: "group", label: "Design" },
      },
    });
    expect(textOf(result).toLowerCase()).toContain("not currently a member");

    const scopeRows = await handle.db
      .select()
      .from(pipedreamConnectionScopes)
      .where(eq(pipedreamConnectionScopes.connectionId, connection.id));
    expect(scopeRows).toHaveLength(0);
  });

  it("refuses to change a connection that isn't the caller's own", async () => {
    const asAlice = await startServerAs(alice);
    await asAlice.client.callTool({
      name: "connect_app",
      arguments: { appSlug: "figma" },
    });
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "figma"),
          eq(pipedreamConnections.connectorJid, alice),
        ),
      );
    if (!connection) throw new Error("expected the figma connection to exist");

    const asBob = await startServerAs(bob, {
      groupJids: new Set([designGroupJid]),
    });
    const result = await asBob.client.callTool({
      name: "set_connection_scope",
      arguments: {
        connectionId: connection.id,
        target: { kind: "classification", classification: "read" },
        scope: { kind: "group", label: "Design" },
      },
    });
    expect(textOf(result).toLowerCase()).toContain("that's yours");
  });
});

describe("revoke_connection", () => {
  it("revokes the caller's own connection", async () => {
    const { client } = await startServerAs(alice);
    await client.callTool({
      name: "connect_app",
      arguments: { appSlug: "trello" },
    });
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "trello"),
          eq(pipedreamConnections.connectorJid, alice),
        ),
      );
    if (!connection) throw new Error("expected the trello connection to exist");

    const result = await client.callTool({
      name: "revoke_connection",
      arguments: { connectionId: connection.id },
    });
    expect(textOf(result).toLowerCase()).toContain("revoked");

    const [after] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(eq(pipedreamConnections.id, connection.id));
    expect(after?.revokedAt).not.toBeNull();
  });

  it("refuses to revoke someone else's connection", async () => {
    const asAlice = await startServerAs(alice);
    await asAlice.client.callTool({
      name: "connect_app",
      arguments: { appSlug: "asana" },
    });
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "asana"),
          eq(pipedreamConnections.connectorJid, alice),
        ),
      );
    if (!connection) throw new Error("expected the asana connection to exist");

    const asBob = await startServerAs(bob);
    const result = await asBob.client.callTool({
      name: "revoke_connection",
      arguments: { connectionId: connection.id },
    });
    expect(textOf(result).toLowerCase()).toContain("couldn't find an active connection");

    const [after] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(eq(pipedreamConnections.id, connection.id));
    expect(after?.revokedAt).toBeNull();
  });
});

describe("manage_connections (admin override)", () => {
  it("lets a holder revoke someone else's connection", async () => {
    const asAlice = await startServerAs(alice);
    await asAlice.client.callTool({
      name: "connect_app",
      arguments: { appSlug: "dropbox" },
    });
    const [connection] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(
        and(
          eq(pipedreamConnections.organizationId, organizationId),
          eq(pipedreamConnections.appSlug, "dropbox"),
          eq(pipedreamConnections.connectorJid, alice),
        ),
      );
    if (!connection) throw new Error("expected the dropbox connection to exist");

    const asAdminBob = await startServerAs(bob, { hasManageConnections: true });
    const result = await asAdminBob.client.callTool({
      name: "revoke_connection",
      arguments: { connectionId: connection.id },
    });
    expect(textOf(result).toLowerCase()).toContain("revoked");

    const [after] = await handle.db
      .select()
      .from(pipedreamConnections)
      .where(eq(pipedreamConnections.id, connection.id));
    expect(after?.revokedAt).not.toBeNull();
  });

  it("shows every connection in the organization, not just the caller's own", async () => {
    const asAlice = await startServerAs(alice);
    await asAlice.client.callTool({
      name: "connect_app",
      arguments: { appSlug: "airtable" },
    });

    const asAdminBob = await startServerAs(bob, { hasManageConnections: true });
    const result = await asAdminBob.client.callTool({
      name: "list_connections",
      arguments: {},
    });
    expect(textOf(result)).toContain("airtable");

    // Without the capability, bob still sees only his own connections.
    const asPlainBob = await startServerAs(bob);
    const plainResult = await asPlainBob.client.callTool({
      name: "list_connections",
      arguments: {},
    });
    expect(textOf(plainResult)).not.toContain("airtable");
  });
});
