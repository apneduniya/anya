/**
 * Proves the browser primitive against a real headless Chromium (Playwright)
 * and a real Postgres (`canAccessWorkspace`) — not a mock of either. Same
 * reasoning as every other `*.live.test.ts` here: the wire protocol and the
 * actual persistent-profile behaviour are exactly the parts a fake can't
 * honestly exercise.
 *
 * A tiny local HTTP page (this file's own `startCookiePage`) stands in for
 * "a real site with a login" — `example.com` is used for the plain
 * navigate/read_page proof, but persistence has to be tested against a page
 * this file controls, since nothing here can set a cookie on someone else's
 * domain. The page's own script sets a cookie on first visit and reports it
 * back on every later visit, so "does navigate → read_page see it on a
 * *second*, separate server instance" is a real, direct proof that the
 * on-disk profile — not the in-memory browser process — is what persists.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test` (real Chromium
 * launches are slow and this needs `DATABASE_URL`).
 */
import { createServer, type Server as HttpServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import type { Asker } from "../../scope/types.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { browserProfileDir } from "./profile.js";
import { startBrowserToolServer } from "./server.js";

const config = loadConfig();
let handle: DbHandle;
let baseDir: string;
let cookiePage: { readonly url: string; close(): Promise<void> };

const owner = toJid("919876500181@s.whatsapp.net");
const other = toJid("919876500182@s.whatsapp.net");
const groupMember = toJid("919876500183@s.whatsapp.net");
const group = toJid("120363000000000181@g.us");

function asker(jid: Jid, overrides: Partial<Omit<Asker, "jid">> = {}): Asker {
  return {
    jid,
    isOrganiser: overrides.isOrganiser ?? false,
    groupJids: overrides.groupJids ?? new Set<Jid>(),
    roleTierIds: overrides.roleTierIds ?? new Set<string>(),
  };
}

/** A page that sets a cookie on first visit and reports "returning" on every
 * later visit from the same profile — the one real, controllable signal
 * that a persistent Chromium context actually persisted something. */
function startCookiePage(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server: HttpServer = createServer((req, res) => {
    const cookieHeader = req.headers.cookie ?? "";
    const seen = cookieHeader.includes("visited=1");
    // Max-Age is load-bearing, not decoration: with no expiry this is a
    // *session* cookie, which every real browser (Chromium included)
    // correctly discards on restart — that's what a first attempt at this
    // test got wrong, and it's worth remembering exactly here, since a
    // future reader could otherwise "fix" this back into a false failure.
    res.setHeader(
      "Set-Cookie",
      "visited=1; Path=/; SameSite=Lax; Max-Age=3600",
    );
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<!doctype html><html><body>${seen ? "returning visitor" : "first visit"}</body></html>`,
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("failed to bind cookie test page"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/`,
        close: () => new Promise((res2) => server.close(() => res2())),
      });
    });
  });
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
    path.join(os.tmpdir(), "anya-browser-server-live-"),
  );
  cookiePage = await startCookiePage();
});

afterAll(async () => {
  await cookiePage.close();
  await handle.close();
  await fs.rm(baseDir, { recursive: true, force: true });
});

describe("startBrowserToolServer (live)", () => {
  it("navigates a real page and reads its title and visible text", async () => {
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    expect(server).not.toBeNull();
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      const result = await client.callTool({
        name: "navigate",
        arguments: { url: "https://example.com" },
      });
      const text = textOf(result);
      expect(text).toContain("Example Domain");

      const read = await client.callTool({ name: "read_page", arguments: {} });
      expect(textOf(read)).toContain("Example Domain");
    } finally {
      await client.close();
      await server.close();
    }
  }, 30_000);

  it("persists a real cookie in the on-disk profile across two separate server instances", async () => {
    const scopeOwner = toJid(
      `919876500${190 + Math.floor(Math.random() * 9)}@s.whatsapp.net`,
    );

    const first = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!first) throw new Error("expected a server");
    const firstClient = await connectClient(first.url);
    try {
      const firstVisit = await firstClient.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(firstVisit)).toContain("first visit");
    } finally {
      await firstClient.close();
      await first.close(); // closes the Chromium process — the profile directory remains
    }

    const second = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!second) throw new Error("expected a server");
    const secondClient = await connectClient(second.url);
    try {
      const secondVisit = await secondClient.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(secondVisit)).toContain("returning visitor");
    } finally {
      await secondClient.close();
      await second.close();
    }
  }, 30_000);

  it("keeps two different scopes' browser profiles fully separate", async () => {
    const scopeA = toJid("919876500184@s.whatsapp.net");
    const scopeB = toJid("919876500185@s.whatsapp.net");

    const serverA = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeA,
      asker: asker(scopeA),
      turn: { kind: "dm", peerJid: scopeA },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!serverA) throw new Error("expected a server");
    try {
      const clientA = await connectClient(serverA.url);
      try {
        const visit = await clientA.callTool({
          name: "navigate",
          arguments: { url: cookiePage.url },
        });
        expect(textOf(visit)).toContain("first visit");
      } finally {
        await clientA.close();
      }
    } finally {
      await serverA.close();
    }

    const serverB = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeB,
      asker: asker(scopeB),
      turn: { kind: "dm", peerJid: scopeB },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!serverB) throw new Error("expected a server");
    try {
      const clientB = await connectClient(serverB.url);
      try {
        // scope B has never visited this page — must NOT see scope A's cookie.
        const visit = await clientB.callTool({
          name: "navigate",
          arguments: { url: cookiePage.url },
        });
        expect(textOf(visit)).toContain("first visit");
      } finally {
        await clientB.close();
      }
    } finally {
      await serverB.close();
    }
  }, 30_000);

  it("clear_browser_session wipes accumulated state — a later visit is 'first visit' again", async () => {
    const scopeOwner = toJid("919876500186@s.whatsapp.net");

    const first = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!first) throw new Error("expected a server");
    const firstClient = await connectClient(first.url);
    try {
      const visit = await firstClient.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(visit)).toContain("first visit");

      const cleared = await firstClient.callTool({
        name: "clear_browser_session",
        arguments: {},
      });
      expect(textOf(cleared)).toContain("Done");
    } finally {
      await firstClient.close();
      await first.close();
    }

    const profileDir = browserProfileDir(baseDir, {
      kind: "private",
      ownerJid: scopeOwner,
    });
    const stillExists = await fs
      .stat(profileDir)
      .then(() => true)
      .catch(() => false);
    expect(stillExists).toBe(false);

    const second = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    if (!second) throw new Error("expected a server");
    const secondClient = await connectClient(second.url);
    try {
      const visit = await secondClient.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(visit)).toContain("first visit");
    } finally {
      await secondClient.close();
      await second.close();
    }
  }, 30_000);

  it("returns null (no server) for a group turn the asker isn't a member of", async () => {
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: other,
      asker: asker(other), // no groupJids — not a member of `group`
      turn: { kind: "group", groupJid: group, configured: true },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    expect(server).toBeNull();
  });

  it("mounts for a real member of the group turn", async () => {
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: groupMember,
      asker: asker(groupMember, { groupJids: new Set([group]) }),
      turn: { kind: "group", groupJid: group, configured: true },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
    });
    expect(server).not.toBeNull();
    await server?.close();
  });
});
