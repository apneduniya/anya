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
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import { createLogger } from "../../lib/logger.js";
import type { Asker } from "../../scope/types.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { browserProfileDir } from "./profile.js";
import { startBrowserToolServer } from "./server.js";
import { createBrowserContextRegistry, type BrowserContextRegistry } from "./context-registry.js";
import { openWorkspaceStore } from "../../workspace/store.js";

const testLog = createLogger({ level: "silent", pretty: false });

const config = loadConfig();
let handle: DbHandle;
let baseDir: string;
let cookiePage: { readonly url: string; close(): Promise<void> };
let formPage: { readonly url: string; close(): Promise<void> };
// One shared registry across every test in this file (2026-08-22) — matches
// how `src/index.ts` constructs exactly one real instance for a whole
// process, never one per turn/call. `closeAll()` in `afterAll` is this
// file's own version of the graceful-shutdown hook `index.ts` calls on
// SIGTERM, so no test leaks a real Chromium process past this file's run.
let contextRegistry: BrowserContextRegistry;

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
function startCookiePage(): Promise<{
  readonly url: string;
  close(): Promise<void>;
}> {
  const server: HttpServer = createServer((req, res) => {
    const cookieHeader = req.headers.cookie ?? "";
    const seen = cookieHeader.includes("visited=1");
    // Max-Age is load-bearing, not decoration: with no expiry this is a
    // *session* cookie, which every real browser (Chromium included)
    // correctly discards on restart — that's what a first attempt at this
    // test got wrong, and it's worth remembering exactly here, since a
    // future reader could otherwise "fix" this back into a false failure.
    res.setHeader("Set-Cookie", "visited=1; Path=/; SameSite=Lax; Max-Age=3600");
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

/** A deliberately long page — comfortably past `MAX_PAGE_CHARS` (6,000) — so
 * the pagination and full-save paths are exercised against a real render
 * rather than a mock. Numbered lines make it trivial to assert that the tail
 * of the document actually survived. */
function startLongPage(): Promise<{
  readonly url: string;
  close(): Promise<void>;
}> {
  const lines = Array.from(
    { length: 400 },
    (_, i) => `<p>line ${i + 1} of four hundred, padding padding padding</p>`,
  ).join("");
  const server: HttpServer = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<!doctype html><html><head><title>Long Doc</title></head><body>${lines}<p>THE-VERY-END</p></body></html>`,
    );
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** A page with a scrollable tall section, a `<select>`, a search input, and
 * a link — exercises `scroll`/`select_option`/`press_key`/`wait_for`/
 * `go_back`/`screenshot` against real, controllable DOM, not a third-party
 * site whose markup could change out from under this test. */
function startFormPage(): Promise<{
  readonly url: string;
  close(): Promise<void>;
}> {
  const server: HttpServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/page2") {
      res.end(`<!doctype html><html><body>second page</body></html>`);
      return;
    }
    res.end(
      `<!doctype html><html><body>
        <div style="height:2000px">tall content</div>
        <p id="bottom-marker">bottom marker reached</p>
        <select id="fruit"><option value="apple">Apple</option><option value="banana">Banana</option></select>
        <input id="search" />
        <div id="search-result" style="display:none">search submitted</div>
        <input type="file" id="upload" />
        <div id="upload-result"></div>
        <script>
          document.getElementById('search').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') document.getElementById('search-result').style.display = 'block';
          });
          document.getElementById('upload').addEventListener('change', (e) => {
            document.getElementById('upload-result').textContent =
              'uploaded: ' + e.target.files[0].name;
          });
        </script>
        <a href="/page2">go to page 2</a>
      </body></html>`,
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("failed to bind form test page"));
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
  await client.connect(transport as unknown as Parameters<typeof client.connect>[0]);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  return (content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "anya-browser-server-live-"));
  cookiePage = await startCookiePage();
  formPage = await startFormPage();
  contextRegistry = createBrowserContextRegistry({
    clock: () => new Date(),
    log: testLog,
    // Long enough that nothing in this file's own run (seconds to low tens
    // of seconds) ever idle-evicts mid-test; short reap interval so a test
    // that deliberately evicts via `closeAll`/`evict` sees it take effect
    // promptly rather than waiting on a production-scale timeout.
    idleTimeoutMs: 5 * 60_000,
    maxConcurrentContexts: 10,
  });
});

afterAll(async () => {
  await cookiePage.close();
  await formPage.close();
  await contextRegistry.closeAll();
  await handle.close();
  await fs.rm(baseDir, { recursive: true, force: true });
});

// Real test hygiene, not a production code path (see `evictAll`'s own doc
// comment in `context-registry.ts`): this whole file's tests run in
// milliseconds, far faster than the production-scale idle timeout above
// would ever fire, so without this every test's Chromium context would
// stay alive into the next one — accumulating into real
// `launchPersistentContext` failures once enough piled up, found live
// running this exact file before this hook existed.
afterEach(async () => {
  await contextRegistry.evictAll();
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
      log: testLog,
      contextRegistry,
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

  it("exercises scroll, select_option, press_key, wait_for, go_back, and screenshot for real", async () => {
    const scopeOwner = toJid("919876500187@s.whatsapp.net");
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      await client.callTool({
        name: "navigate",
        arguments: { url: formPage.url },
      });

      const scrolled = await client.callTool({
        name: "scroll",
        arguments: { direction: "bottom" },
      });
      // NOT asserted on the returned text: `readVisibleText` is
      // `body.innerText`, which is not viewport-scoped, so "bottom marker
      // reached" is present whether or not the scroll did anything at all —
      // the assertion that used to live here passed vacuously. (That same
      // fact is why `scroll`'s description now points at `read_page`'s
      // fromChar for reading past the cap.) Assert the real effect instead.
      expect(textOf(scrolled)).toContain("Scrolled bottom");
      const scrollY = textOf(
        await client.callTool({
          name: "evaluate_js",
          arguments: { code: "window.scrollY" },
        }),
      );
      expect(Number(scrollY.trim())).toBeGreaterThan(0);

      const selected = await client.callTool({
        name: "select_option",
        arguments: { selector: "#fruit", value: "banana" },
      });
      expect(textOf(selected)).toContain("Done");

      await client.callTool({
        name: "click",
        arguments: { selector: "#search" },
      });
      await client.callTool({
        name: "type_text",
        arguments: { selector: "#search", text: "hello" },
      });
      await client.callTool({ name: "press_key", arguments: { key: "Enter" } });

      const waited = await client.callTool({
        name: "wait_for",
        arguments: { text: "search submitted" },
      });
      expect(textOf(waited)).toContain("search submitted");

      const screenshot = await client.callTool({
        name: "screenshot",
        arguments: {},
      });
      const imageContent = (
        screenshot as {
          content: Array<{ type: string; data?: string; mimeType?: string }>;
        }
      ).content;
      expect(imageContent[0]?.type).toBe("image");
      expect(imageContent[0]?.mimeType).toBe("image/png");
      expect(imageContent[0]?.data?.length ?? 0).toBeGreaterThan(100);

      await client.callTool({
        name: "navigate",
        arguments: { url: `${formPage.url}page2` },
      });
      const wentBack = await client.callTool({
        name: "go_back",
        arguments: {},
      });
      expect(textOf(wentBack)).toContain("bottom marker reached");
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);

  it("exercises go_forward, hover, tab management, upload_file, and evaluate_js for real", async () => {
    const scopeOwner = toJid("919876500188@s.whatsapp.net");
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");

    // Written directly through the workspace store (not through the browser
    // server) — upload_file reads from the same on-disk scope, the same way
    // a real turn would have gotten a file there via write_file first.
    const store = openWorkspaceStore(baseDir, 50 * 1024 * 1024, {
      kind: "private",
      ownerJid: scopeOwner,
    });
    await store.put("notes.txt", Buffer.from("uploaded via test"));

    const client = await connectClient(server.url);
    try {
      await client.callTool({
        name: "navigate",
        arguments: { url: formPage.url },
      });

      const hovered = await client.callTool({
        name: "hover",
        arguments: { selector: "#fruit" },
      });
      expect(textOf(hovered)).toContain("Done");

      const uploaded = await client.callTool({
        name: "upload_file",
        arguments: { selector: "#upload", workspacePath: "notes.txt" },
      });
      expect(textOf(uploaded)).toContain("Done");
      const afterUpload = await client.callTool({
        name: "read_page",
        arguments: {},
      });
      expect(textOf(afterUpload)).toContain("uploaded: notes.txt");

      const evaluated = await client.callTool({
        name: "evaluate_js",
        arguments: { code: "document.querySelectorAll('a').length" },
      });
      expect(textOf(evaluated)).toBe("1");

      const opened = await client.callTool({
        name: "new_tab",
        arguments: { url: `${formPage.url}page2` },
      });
      expect(textOf(opened)).toContain("Done");

      const tabs = await client.callTool({ name: "list_tabs", arguments: {} });
      const tabsText = textOf(tabs);
      expect(tabsText).toContain("0.");
      expect(tabsText).toContain("1.");
      expect(tabsText).toContain("(active)");

      const switched = await client.callTool({
        name: "switch_tab",
        arguments: { index: 0 },
      });
      expect(textOf(switched)).toContain("Done");
      const backOnZero = await client.callTool({
        name: "read_page",
        arguments: {},
      });
      expect(textOf(backOnZero)).toContain("bottom marker reached");

      const closed = await client.callTool({
        name: "close_tab",
        arguments: { index: 1 },
      });
      expect(textOf(closed)).toContain("Done");
      const tabsAfterClose = await client.callTool({
        name: "list_tabs",
        arguments: {},
      });
      expect(textOf(tabsAfterClose)).not.toContain("1.");

      await client.callTool({
        name: "navigate",
        arguments: { url: `${formPage.url}page2` },
      });
      await client.callTool({ name: "go_back", arguments: {} });
      const forward = await client.callTool({
        name: "go_forward",
        arguments: {},
      });
      expect(textOf(forward)).toContain("second page");
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);

  it("upload_file refuses a workspacePath reaching into the reserved browser-profile directory", async () => {
    const scopeOwner = toJid("919876500199@s.whatsapp.net");
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");

    // Planted directly through the store — standing in for a real Chromium
    // cookie/session file, without needing this scope's actual profile to
    // have logged into anything. Found in review (Greptile, 2026-08-14):
    // `upload_file` used to read straight through `store.get` with no
    // reserved-path check of its own (that guard previously existed only in
    // `tools/workspace/server.ts`), so a path like this would have
    // succeeded and uploaded the bytes to the open page.
    const store = openWorkspaceStore(baseDir, 50 * 1024 * 1024, {
      kind: "private",
      ownerJid: scopeOwner,
    });
    await store.put(
      ".browser-profile/Default/Cookies",
      Buffer.from("pretend-real-session-cookie-bytes"),
    );

    const client = await connectClient(server.url);
    try {
      await client.callTool({
        name: "navigate",
        arguments: { url: formPage.url },
      });

      const uploaded = await client.callTool({
        name: "upload_file",
        arguments: {
          selector: "#upload",
          workspacePath: ".browser-profile/Default/Cookies",
        },
      });
      expect(textOf(uploaded)).toContain("isn't part of this workspace's files");

      // The page's own file input must never have received anything —
      // confirms the refusal happened *before* `page.setInputFiles`, not
      // just in the tool's reply text.
      const afterAttempt = await client.callTool({
        name: "read_page",
        arguments: {},
      });
      expect(textOf(afterAttempt)).not.toContain("uploaded:");

      // The same bypass attempts found in the workspace-server review —
      // a leading "./" and a redundant "x/../" — must be refused too, not
      // just the bare reserved directory name.
      const bypassAttempt1 = await client.callTool({
        name: "upload_file",
        arguments: {
          selector: "#upload",
          workspacePath: "./.browser-profile/Default/Cookies",
        },
      });
      expect(textOf(bypassAttempt1)).toContain("isn't part of this workspace's files");

      const bypassAttempt2 = await client.callTool({
        name: "upload_file",
        arguments: {
          selector: "#upload",
          workspacePath: "x/../.browser-profile/Default/Cookies",
        },
      });
      expect(textOf(bypassAttempt2)).toContain("isn't part of this workspace's files");
    } finally {
      await client.close();
      await server.close();
    }
  }, 30_000);

  it("persists a real cookie in the on-disk profile across two separate server instances", async () => {
    const scopeOwner = toJid(`919876500${190 + Math.floor(Math.random() * 9)}@s.whatsapp.net`);

    const first = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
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
      await first.close(); // only closes this call's MCP transport now (2026-08-22)
    }
    // Force a genuinely fresh Chromium launch for `second`, rather than the
    // registry transparently handing back the same live process `first`
    // used — the whole point of this test is proving the *on-disk* profile
    // persists, not that an in-memory process happened to still be around.
    await contextRegistry.evict(
      browserProfileDir(baseDir, { kind: "private", ownerJid: scopeOwner }),
    );

    const second = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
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

  it("keeps the SAME live tab open across two separate turns, with no re-navigate needed — the real 2026-08-22 bug", async () => {
    // This is the actual production bug, reproduced directly: `evaluate_js`
    // (or any write-classified browser action) needs a human's "yes" before
    // it runs, and that "yes" necessarily arrives in a *separate* turn —
    // `startBrowserToolServer` is called fresh per turn (ADR 0011 §1) and,
    // before 2026-08-22, closed its Chromium context at the end of every
    // one. So the tab `navigate` opened in the "confirm?" turn was already
    // gone by the time the "yes" turn tried to act on it — confirmed
    // directly against production `journalctl` (six distinct
    // `chromium_headless_` process launches in one 15-minute DM). Without
    // the registry, this test's own `secondTurnRead` below would fail with
    // "Nothing is open yet — use navigate first," exactly like the real
    // conversation did three times in a row.
    const scopeOwner = toJid("919876500188@s.whatsapp.net");

    // "Turn 1": navigate, then the handle closes — same as `turn.ts`'s own
    // `browserServer?.close()` at the end of every real turn.
    const firstTurn = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!firstTurn) throw new Error("expected a server");
    const firstClient = await connectClient(firstTurn.url);
    try {
      const navigated = await firstClient.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(navigated)).toContain("first visit");
    } finally {
      await firstClient.close();
      await firstTurn.close();
    }

    // "Turn 2": a genuinely separate `startBrowserToolServer` call — this
    // one's own `activeHandle` starts `null`, exactly like a real second
    // turn's fresh session. No `evict` in between, unlike the cookie test
    // above: the whole point here is proving the context survives without
    // one, since real turns never call `evict` either.
    const secondTurn = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!secondTurn) throw new Error("expected a server");
    const secondClient = await connectClient(secondTurn.url);
    try {
      // A read-tier tool, deliberately never calling `navigate` again — this
      // is exactly what a real "yes" turn does: act on the tab a prior turn
      // already opened, not re-open it. Must find the SAME page still
      // showing what it showed when `navigate` first loaded it ("first
      // visit" — no reload happens here, so the cookie header a fresh
      // request would now carry is irrelevant), not "nothing is open."
      const secondTurnRead = await secondClient.callTool({
        name: "read_page",
        arguments: {},
      });
      expect(textOf(secondTurnRead)).not.toContain("Nothing is open");
      expect(textOf(secondTurnRead)).toContain("first visit");

      // A write-tier tool acting on that same still-open tab, with no
      // navigate in between either — the literal shape of the real bug
      // (`evaluate_js` needing the tab `navigate` opened two turns ago).
      const evaluated = await secondClient.callTool({
        name: "evaluate_js",
        arguments: { code: "document.title" },
      });
      expect(textOf(evaluated)).not.toContain("Nothing is open");
    } finally {
      await secondClient.close();
      await secondTurn.close();
    }
  }, 30_000);

  it("fails gracefully — not by throwing — when the context dies mid-turn, and heals on the next call", async () => {
    // A real gap caught in code review of the fix above: an earlier version
    // cached the acquired registry handle in a turn-local variable
    // (`activeHandle`) for the rest of the turn. If the underlying context
    // died in between two calls in the *same* turn — idle-reaped, or the
    // Chromium process crashing out-of-band, exactly the case
    // `context-registry.ts`'s own `context.on("close", ...)` listener
    // exists to notice — every later call in that turn kept using the dead
    // reference instead of falling back to "Nothing is open yet." Fixed by
    // never caching: every lookup re-consults the registry. This test
    // reproduces the death mid-turn directly via `evict` (the same effect
    // an idle-reap or a crash has on the registry's own map) and proves the
    // very next call in the same MCP session degrades gracefully, then
    // proves a fresh `navigate` afterward heals it completely.
    const scopeOwner = toJid("919876500189@s.whatsapp.net");
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: scopeOwner,
      asker: asker(scopeOwner),
      turn: { kind: "dm", peerJid: scopeOwner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      const navigated = await client.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(navigated)).toContain("first visit");

      // Simulate the context dying mid-turn — an idle-reap or an
      // out-of-band crash both remove the registry's entry exactly like
      // this does.
      await contextRegistry.evict(
        browserProfileDir(baseDir, { kind: "private", ownerJid: scopeOwner }),
      );

      // The next call in this SAME MCP session (same `client`, same
      // `server` — this is the exact scenario a turn-local cache would
      // have masked) must degrade to the ordinary "nothing is open"
      // message, never throw or hang.
      const afterDeath = await client.callTool({
        name: "read_page",
        arguments: {},
      });
      expect(textOf(afterDeath)).toContain("Nothing is open");

      // And it must actually heal — a fresh navigate relaunches cleanly
      // rather than staying wedged.
      const healed = await client.callTool({
        name: "navigate",
        arguments: { url: cookiePage.url },
      });
      expect(textOf(healed)).not.toContain("Nothing is open");
    } finally {
      await client.close();
      await server.close();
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
      log: testLog,
      contextRegistry,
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
      log: testLog,
      contextRegistry,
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
      log: testLog,
      contextRegistry,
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
      log: testLog,
      contextRegistry,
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
      log: testLog,
      contextRegistry,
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
      log: testLog,
      contextRegistry,
    });
    expect(server).not.toBeNull();
    await server?.close();
  });

  /**
   * Added 2026-08-20. Page text past `MAX_PAGE_CHARS` used to be
   * unreachable by any tool: the overflow was replaced with a "[truncated]"
   * note and there was no way to ask for the rest, so a long page silently
   * became its first 6,000 characters with the model given no signal it held
   * a fragment. Found on a real request (meeting notes on a hosted app) —
   * the first page tried rendered 9,212 characters, so this bit immediately.
   */
  it("pages through a long document with fromChar, reporting the true total each time", async () => {
    const page = await startLongPage();
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      const first = textOf(
        await client.callTool({
          name: "navigate",
          arguments: { url: page.url },
        }),
      );
      // Genuinely longer than one slice, and it says so with a real total.
      expect(first).toMatch(/showing characters 0-6000 of \d{4,}/);
      expect(first).toContain("fromChar: 6000");
      // The tail is NOT in the first slice — that is the whole problem.
      expect(first).not.toContain("THE-VERY-END");

      // Page all the way through, following the offsets the tool itself
      // reports — the real contract is "you can always reach the end", not
      // "the second slice happens to be the last one" (this page takes
      // several). A bounded loop, so a broken offset fails the test instead
      // of hanging it.
      // Only the slice footer has to come off now. The title header used to
      // need stripping too — it was emitted on *every* slice while the
      // offsets indexed the page text alone, so joining slices spliced it
      // mid-document. That was fixed in the product (`pageRead` emits the
      // header only at offset 0) after review pointed out that working
      // around it here was hiding a real defect, so this helper deliberately
      // no longer strips it: if the header ever comes back on a continuation
      // slice, the reassembly check below fails, which is what should happen.
      const bodyOf = (slice: string): string => {
        const at = slice.lastIndexOf("\n\n[showing characters ");
        return at === -1 ? slice : slice.slice(0, at);
      };
      const firstBody = bodyOf(first);
      const titleHeader = "Long Doc\n\n";
      expect(firstBody.startsWith(titleHeader)).toBe(true);
      let collected = firstBody.slice(titleHeader.length);
      let offset = 6000;
      let sawEnd = false;
      for (let i = 0; i < 20; i += 1) {
        const next = textOf(
          await client.callTool({
            name: "read_page",
            arguments: { fromChar: offset },
          }),
        );
        collected += bodyOf(next);
        if (next.includes("this is the end of the page")) {
          sawEnd = true;
          break;
        }
        // Parsed from the advertised `fromChar:`, not from the range end —
        // those are the same number today, and a caller-side variant
        // emitting `next + 1` would be invisible to a range-end check.
        const m = /call read_page again with fromChar: (\d+)/.exec(next);
        if (!m?.[1]) throw new Error(`no continuation offset in: ${next.slice(-160)}`);
        const parsed = Number(m[1]);
        expect(parsed).toBeGreaterThan(offset); // must always advance
        offset = parsed;
      }
      // Paging terminated by reaching the documented end, not by exhausting
      // the loop bound.
      expect(sawEnd).toBe(true);
      // Content only the later slices could hold.
      expect(collected).toContain("line 400 of four hundred");
      expect(collected).toContain("THE-VERY-END");
      // And nothing was lost *between* slices, which is the real contract:
      // reaching the last line only proves paging terminates. Checked
      // byte-for-byte against the same page captured whole, rather than by
      // probing for numbered lines — a one-character drop at a boundary
      // lands inside a line's padding most of the time, so the per-line
      // check review flagged would have missed it roughly half the time.
      await client.callTool({
        name: "save_page_text",
        arguments: { workspacePath: "captured/paged.txt" },
      });
      const store = openWorkspaceStore(baseDir, 50 * 1024 * 1024, {
        kind: "private",
        ownerJid: owner,
      });
      const whole = (await store.get("captured/paged.txt"))?.toString("utf8") ?? "";
      expect(whole.startsWith(titleHeader)).toBe(true);
      expect(collected).toBe(whole.slice(titleHeader.length));
    } finally {
      await client.close();
      await server.close();
      await page.close();
    }
  }, 40_000);

  it("save_page_text writes the whole page to the workspace, untruncated", async () => {
    const page = await startLongPage();
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      await client.callTool({ name: "navigate", arguments: { url: page.url } });
      const saved = textOf(
        await client.callTool({
          name: "save_page_text",
          arguments: { workspacePath: "captured/long.txt" },
        }),
      );
      expect(saved).toContain("captured/long.txt");

      // Read it back through the workspace store — the real proof the tail
      // survived, rather than trusting the confirmation message.
      const store = openWorkspaceStore(baseDir, 50 * 1024 * 1024, {
        kind: "private",
        ownerJid: owner,
      });
      const body = (await store.get("captured/long.txt"))?.toString("utf8") ?? "";
      expect(body.length).toBeGreaterThan(6_000);
      expect(body).toContain("line 1 of four hundred");
      expect(body).toContain("line 400 of four hundred");
      expect(body).toContain("THE-VERY-END");
      expect(body).not.toContain("[truncated");
    } finally {
      await client.close();
      await server.close();
      await page.close();
    }
  }, 40_000);

  it("save_page_text refuses a path reaching into the reserved browser-profile directory", async () => {
    const page = await startLongPage();
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      await client.callTool({ name: "navigate", arguments: { url: page.url } });
      // The write-side mirror of the hole review already caught on
      // upload_file's read side: without this guard, save_page_text could
      // overwrite the live session's own cookie store.
      // All three forms, matching `upload_file`'s own guard test rather than
      // covering only the literal one — same shared predicate, so the point
      // is to keep the two tests from drifting apart later.
      for (const workspacePath of [
        ".browser-profile/Default/Cookies",
        "./.browser-profile/Default/Cookies",
        "notes/../.browser-profile/Default/Cookies",
      ]) {
        const refused = textOf(
          await client.callTool({
            name: "save_page_text",
            arguments: { workspacePath },
          }),
        );
        expect(refused, workspacePath).toContain("isn't part of this workspace's files");
      }
    } finally {
      await client.close();
      await server.close();
      await page.close();
    }
  }, 40_000);

  it("save_page_text writes nothing, and says so, for a page with no readable text", async () => {
    // The one branch a plausible edit (a `.trim()`, or dropping the check)
    // changes silently: without it an empty page would create an empty file
    // and report a successful save of nothing.
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      await client.callTool({
        name: "navigate",
        arguments: { url: "about:blank" },
      });
      const result = textOf(
        await client.callTool({
          name: "save_page_text",
          arguments: { workspacePath: "captured/empty.txt" },
        }),
      );
      expect(result).toContain("no readable text");
      const store = openWorkspaceStore(baseDir, 50 * 1024 * 1024, {
        kind: "private",
        ownerJid: owner,
      });
      expect(await store.get("captured/empty.txt")).toBeNull();
    } finally {
      await client.close();
      await server.close();
    }
  }, 40_000);

  it("never returns a completely empty read, at offset 0 or partway through", async () => {
    // A page with no readable text is normal (blank tab, PDF viewer, a page
    // mid-navigation). Dropping the title header for continuation slices —
    // itself a real fix — meant `read_page(fromChar: N)` on such a page came
    // back as literally nothing: no title, no note, no error. That happens
    // for real when a page redirects between two slices of one paging loop.
    const server = await startBrowserToolServer({
      db: handle.db,
      callerJid: owner,
      asker: asker(owner),
      turn: { kind: "dm", peerJid: owner },
      workspaceBaseDir: baseDir,
      workspaceQuotaBytes: 50 * 1024 * 1024,
      log: testLog,
      contextRegistry,
    });
    if (!server) throw new Error("expected a server");
    const client = await connectClient(server.url);
    try {
      await client.callTool({
        name: "navigate",
        arguments: { url: "about:blank" },
      });
      const atStart = textOf(await client.callTool({ name: "read_page", arguments: {} }));
      expect(atStart.trim().length).toBeGreaterThan(0);
      expect(atStart).toContain("no readable text");

      // A titled page with an empty body must still say where we are. The
      // first version of the empty-slice guard returned a bare sentence,
      // which silently dropped the title from navigate/go_back/go_forward —
      // all three promise it, and go_back/go_forward have no URL of their
      // own for the model to fall back on. An unhydrated SPA shell or a PDF
      // viewer is exactly this shape.
      const titled = textOf(
        await client.callTool({
          name: "navigate",
          arguments: {
            url: "data:text/html,<html><head><title>Q3 Board Report</title></head><body></body></html>",
          },
        }),
      );
      expect(titled).toContain("Q3 Board Report");
      expect(titled).toContain("no readable text");

      const partway = textOf(
        await client.callTool({
          name: "read_page",
          arguments: { fromChar: 6000 },
        }),
      );
      // The assertion that matters: something explanatory, never "".
      expect(partway.trim().length).toBeGreaterThan(0);
      expect(partway).toContain("no page text at that offset");
    } finally {
      await client.close();
      await server.close();
    }
  }, 40_000);
});
