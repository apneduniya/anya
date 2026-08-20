/**
 * Proves the actual wire protocol behind the workspace tools — a real MCP
 * client, a real HTTP server (`startWorkspaceToolServer`), a real Postgres
 * (for `canAccessWorkspace`/`getOrCreateWorkspaceId`), and a real temp
 * directory (for the actual file I/O) — not a mock of any of these. Same
 * reasoning as `tools/memory/server.live.test.ts`: the pure logic is already
 * covered elsewhere (`workspace/{paths,store}.test.ts`,
 * `workspace/{repository,access}.live.test.ts`); what only this file can
 * prove is that the tool schema, the scope-target resolution, and the
 * entitlement check actually compose correctly over the wire.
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
import { chapterGroups, contacts, organizations } from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import type { Asker } from "../../scope/types.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import {
  startWorkspaceToolServer,
  type WorkspaceToolServerHandle,
} from "./server.js";
import { browserProfileDir } from "../browser/profile.js";

const testLog = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;
let baseDir: string;

const priya = toJid("919876500161@s.whatsapp.net");
const rahul = toJid("919876500162@s.whatsapp.net");
const designGroup = toJid("120363000000000161@g.us");

const ORG_SLUG = `workspace-server-live-${randomUUID().slice(0, 8)}`;
let organizationId: string;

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
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
  );
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  return (content as Array<{ type: string; text?: string }>)
    .map((c) => c.text ?? "")
    .join("\n");
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  baseDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "anya-workspace-server-live-"),
  );

  await handle.db
    .insert(contacts)
    .values([{ jid: priya }, { jid: rahul }])
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Workspace Server Live Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db
    .insert(chapterGroups)
    .values({ organizationId, jid: designGroup, label: "Design" });
});

afterAll(async () => {
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.db.delete(contacts).where(inArray(contacts.jid, [priya, rahul]));
  await handle.close();
  await fs.rm(baseDir, { recursive: true, force: true });
});

describe("startWorkspaceToolServer (live)", () => {
  let server: WorkspaceToolServerHandle;
  let client: Client;

  beforeAll(async () => {
    server = await startWorkspaceToolServer({
      db: handle.db,
      callerJid: priya,
      asker: asker(priya, {
        groupJids: new Set([designGroup]),
        isOrganiser: false,
      }),
      organizationId,
      turn: { kind: "dm", peerJid: priya },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 1024 * 1024,
      log: testLog,
    });
    client = await connectClient(server.url);
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it("writes a file to the ambient (DM) workspace and reads it back", async () => {
    const content = `live workspace test ${randomUUID()}`;
    const written = await client.callTool({
      name: "write_file",
      arguments: { path: "notes.txt", content },
    });
    expect(textOf(written)).toContain("Done");

    const read = await client.callTool({
      name: "read_file",
      arguments: { path: "notes.txt" },
    });
    expect(textOf(read)).toBe(content);

    const listed = await client.callTool({
      name: "list_files",
      arguments: {},
    });
    expect(textOf(listed)).toContain("notes.txt");
  });

  it("refuses to expose the browser primitive's reserved profile directory through any file tool", async () => {
    // Simulates what tools/browser/server.ts actually creates on disk —
    // this file doesn't depend on that module to avoid a real Chromium
    // launch just to prove a path-refusal rule, but the directory name has
    // to be the real one or this test would prove nothing.
    const profileDir = browserProfileDir(baseDir, {
      kind: "private",
      ownerJid: priya,
    });
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(profileDir, "Cookies"), "not your business");

    const listed = await client.callTool({ name: "list_files", arguments: {} });
    expect(textOf(listed)).not.toContain(".browser-profile");

    const read = await client.callTool({
      name: "read_file",
      arguments: { path: ".browser-profile/Cookies" },
    });
    expect(textOf(read)).toContain("isn't part of this workspace's files");

    const written = await client.callTool({
      name: "write_file",
      arguments: { path: ".browser-profile/Cookies", content: "tampered" },
    });
    expect(textOf(written)).toContain("isn't part of this workspace's files");

    const deleted = await client.callTool({
      name: "delete_file",
      arguments: { path: ".browser-profile/Cookies" },
    });
    expect(textOf(deleted)).toContain("isn't part of this workspace's files");

    // Confirms the refusal actually held — the file tools never touched it.
    const stillThere = await fs.readFile(
      path.join(profileDir, "Cookies"),
      "utf8",
    );
    expect(stillThere).toBe("not your business");
  });

  it("deletes a file; reading it afterwards reports it's gone, not an error", async () => {
    await client.callTool({
      name: "write_file",
      arguments: { path: "temp.txt", content: "x" },
    });
    const deleted = await client.callTool({
      name: "delete_file",
      arguments: { path: "temp.txt" },
    });
    expect(textOf(deleted)).toContain("Done");

    const read = await client.callTool({
      name: "read_file",
      arguments: { path: "temp.txt" },
    });
    expect(textOf(read)).toContain("no file at that path");
  });

  it("refuses a path-traversal attempt with a plain message, not a protocol error", async () => {
    const result = await client.callTool({
      name: "write_file",
      arguments: { path: "../../escape.txt", content: "x" },
    });
    expect(textOf(result)).toContain("isn't valid for this workspace");
  });

  it("reaches the Design group's workspace by label, distinct from priya's own", async () => {
    const written = await client.callTool({
      name: "write_file",
      arguments: {
        path: "agenda.txt",
        content: "group content",
        scope: { kind: "group", label: "Design" },
      },
    });
    expect(textOf(written)).toContain("Done");

    // Not visible from the ambient (private) workspace — genuinely a
    // different workspace, not the same directory under a different label.
    const readAmbient = await client.callTool({
      name: "read_file",
      arguments: { path: "agenda.txt" },
    });
    expect(textOf(readAmbient)).toContain("no file at that path");

    const readGroup = await client.callTool({
      name: "read_file",
      arguments: {
        path: "agenda.txt",
        scope: { kind: "group", label: "Design" },
      },
    });
    expect(textOf(readGroup)).toBe("group content");
  });

  it("refuses a group the caller isn't a member of", async () => {
    const otherGroup = toJid("120363000000000162@g.us");
    await handle.db
      .insert(chapterGroups)
      .values({ organizationId, jid: otherGroup, label: "Web3" });
    try {
      const result = await client.callTool({
        name: "read_file",
        arguments: {
          path: "anything.txt",
          scope: { kind: "group", label: "Web3" },
        },
      });
      expect(textOf(result)).toContain("isn't something you can reach");
    } finally {
      await handle.db
        .delete(chapterGroups)
        .where(eq(chapterGroups.jid, otherGroup));
    }
  });

  it("refuses the organisers workspace for a non-organiser", async () => {
    const result = await client.callTool({
      name: "read_file",
      arguments: { path: "anything.txt", scope: { kind: "organisers" } },
    });
    expect(textOf(result)).toContain("isn't something you can reach");
  });

  it("has no parameter through which 'private' could mean someone else's — it always resolves to the caller's own JID", async () => {
    const rahulServer = await startWorkspaceToolServer({
      db: handle.db,
      callerJid: rahul,
      asker: asker(rahul),
      organizationId,
      turn: { kind: "dm", peerJid: rahul },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 1024 * 1024,
      log: testLog,
    });
    const rahulClient = await connectClient(rahulServer.url);
    try {
      // Rahul's own "private" scope selector never reaches priya's files,
      // even though priya's server wrote "notes.txt" into a private scope
      // above — there is no argument through which to name her JID instead
      // of his own.
      const result = await rahulClient.callTool({
        name: "read_file",
        arguments: { path: "notes.txt", scope: { kind: "private" } },
      });
      expect(textOf(result)).toContain("no file at that path");

      const tools = await rahulClient.listTools();
      const writeTool = tools.tools.find((t) => t.name === "write_file");
      const writeToolProperties = (writeTool?.inputSchema.properties ??
        {}) as Record<string, unknown>;
      const properties = Object.keys(writeToolProperties);
      expect(properties.sort()).toEqual(["content", "path", "scope"]);
      const scopeSchema = writeToolProperties.scope as { anyOf?: unknown };
      // The private branch of the scope union carries no owner/jid field at
      // all — confirmed structurally, not just by behaviour above.
      expect(JSON.stringify(scopeSchema)).not.toContain("ownerJid");
      expect(JSON.stringify(scopeSchema)).not.toContain("jid");
    } finally {
      await rahulClient.close();
      await rahulServer.close();
    }
  });

  /**
   * Added 2026-08-20 alongside `tools/browser/`'s `save_page_text`. This
   * tool was the second half of the same bug: a whole page could be written
   * to a file, and then only its first `MAX_FILE_CHARS` (8,000) characters
   * could ever be read back, with a "[truncated — N more]" note and no way
   * to ask for the N. The fragment came back one layer down.
   */
  it("pages a long file back gaplessly with fromChar, reporting the true total", async () => {
    // Numbered lines, comfortably past 8,000 characters, so a dropped or
    // duplicated span at a slice boundary is directly visible.
    const lines = Array.from(
      { length: 600 },
      (_, i) => `line ${i + 1} of six hundred, padding padding padding`,
    );
    const content = lines.join("\n");
    expect(content.length).toBeGreaterThan(8_000);
    await client.callTool({
      name: "write_file",
      arguments: { path: "long/transcript.txt", content },
    });

    const bodyOf = (slice: string): string => {
      const at = slice.lastIndexOf("\n\n[showing characters ");
      return at === -1 ? slice : slice.slice(0, at);
    };

    let reassembled = "";
    let offset = 0;
    let sawEnd = false;
    for (let i = 0; i < 20; i += 1) {
      const out = textOf(
        await client.callTool({
          name: "read_file",
          arguments: { path: "long/transcript.txt", fromChar: offset },
        }),
      );
      expect(out).toContain(`of ${content.length}`); // the true total, every slice
      reassembled += bodyOf(out);
      if (out.includes("this is the end of the file")) {
        sawEnd = true;
        break;
      }
      // The advertised offset itself, not the range end — see the browser
      // live test for why those are not the same assertion.
      const m =
        /call read_file again with the same path and fromChar: (\d+)/.exec(out);
      if (!m?.[1])
        throw new Error(`no continuation offset in: ${out.slice(-160)}`);
      const next = Number(m[1]);
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(sawEnd).toBe(true);
    // The assertion that matters: byte-for-byte, nothing lost between slices.
    expect(reassembled).toBe(content);
    expect(reassembled).not.toContain("[truncated");
  });

  it("returns a short file bare, with no slice note at all", async () => {
    await client.callTool({
      name: "write_file",
      arguments: { path: "short/note.txt", content: "just a short note" },
    });
    const out = textOf(
      await client.callTool({
        name: "read_file",
        arguments: { path: "short/note.txt" },
      }),
    );
    expect(out).toBe("just a short note");
  });

  it("reports an empty file as empty rather than returning an empty result", async () => {
    // An empty tool result reads as a failure rather than as a fact about
    // the file. `save_page_text` and `read_page` each guard the same shape.
    await client.callTool({
      name: "write_file",
      arguments: { path: "empty/nothing.txt", content: "" },
    });
    const out = textOf(
      await client.callTool({
        name: "read_file",
        arguments: { path: "empty/nothing.txt" },
      }),
    );
    expect(out).toBe("That file is empty.");
  });
});
