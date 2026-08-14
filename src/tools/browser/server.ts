/// <reference lib="dom" />
// The line above brings in `window`/`document` types for this file only
// (the project's own tsconfig deliberately has no "dom" in `lib` — this is
// a Node process, not a browser) — needed because `scroll`'s
// `page.evaluate` callback below runs *inside* the real browser Playwright
// controls, not in this Node process, even though it's typechecked
// alongside everything else in this file.
/**
 * The self-authored MCP server behind the browser automation primitive
 * (plan 0005 Phase 5) — `navigate`, `read_page`, `click`, `type_text`,
 * `screenshot`, `scroll`, `press_key`, `wait_for`, `go_back`,
 * `select_option`, `clear_browser_session`. Same closed-over-identity
 * discipline as every other self-authored server here (`tools/memory/
 * server.ts`'s header note on why that isn't optional), with one real
 * architectural difference from the rest: this is the one primitive that
 * manages a real, stateful external process (a Chromium instance), not
 * just a database/filesystem read or write.
 *
 * **Tool set widened 2026-08-14 against a real competitive comparison**
 * (OpenClaw, Nous Research's Hermes Agent, `vercel-labs/agent-browser`,
 * Microsoft's `@playwright/mcp` — all real, all verified directly against
 * their own docs/source, not recalled). The original 5-tool set covered
 * navigate/read/click/type/clear-session but was missing several actions
 * present in every one of those four: a screenshot, scrolling, a raw key
 * press (Enter after typing into a search box is a very ordinary browsing
 * action none of the original 5 tools could do), waiting for dynamic
 * content, back-navigation, and selecting a `<select>` dropdown option —
 * none of which `click`/`type_text` alone can express. Added those six;
 * deliberately still **not** matching everything every competitor has —
 * see this file's own reasoning below on what was left out and why.
 *
 * **Deliberately still excluded, and why, so this isn't read as an
 * oversight:** arbitrary JS evaluation (real in OpenClaw/agent-browser/
 * playwright-mcp) is a materially different, higher-risk capability than
 * anything else here — it is not "one more browsing action," it is a way
 * to bypass every other tool's own boundary, and adding it would need its
 * own deliberate risk discussion, not a drive-by parity fix. Multi-tab
 * management (real in OpenClaw/agent-browser/playwright-mcp) is real
 * complexity with low value for what Anya is actually asked to do on
 * someone's behalf; file upload (playwright-mcp only) and download
 * handling (OpenClaw only) are genuinely niche across the comparison set,
 * not a majority feature being skipped. If any of these turn out to be
 * needed in practice, they're additive later — nothing about the tool set
 * below forecloses it.
 *
 * **No cross-scope selector, unlike `tools/workspace/server.ts`.** A turn
 * only ever reaches its own *ambient* profile (`workspace/scope.ts`'s
 * `ambientWorkspaceScope` — a DM's own private profile, or the current
 * group's shared one) — deliberately narrower for v1, since a group profile
 * is always human-created (your own stated rule) and there is no natural
 * "reach a group's browser profile from a DM" case yet to support. If that
 * changes, the scope-selector pattern `tools/workspace/server.ts` already
 * has is the template to copy, not reinvent.
 *
 * **The profile is a real, persistent, ambient Chromium profile — never
 * broker-injected credentials.** It lives at a reserved path inside the
 * scope's own filesystem workspace (`tools/browser/profile.ts`), so it
 * inherits that primitive's scope isolation and shared storage quota for
 * free; `tools/workspace/server.ts` refuses to expose that reserved path
 * through its own file tools, so the two primitives cannot read or corrupt
 * each other's data through the wrong surface.
 *
 * **One fresh Chromium *process* per turn, matching ADR 0011 §1's "one
 * fresh session, never resumed"** applied consistently — what persists
 * across turns is the on-disk profile directory (cookies, local storage, a
 * real login), never a long-lived browser process kept alive between
 * turns. Lazily launched on the first tool call that needs it (a real
 * Chromium launch is genuine overhead, unlike this codebase's other
 * servers, whose "cost" is an in-process HTTP listener) — a turn that never
 * calls a browser tool pays nothing for this server having been mounted.
 *
 * **A real, known concurrency gap, stated rather than hidden:** two turns
 * in the same scope at genuinely the same moment would both try to open the
 * same on-disk profile, and Chromium's own profile lock can make the second
 * launch fail. Caught and reported as a plain "try again in a moment"
 * rather than crashing the turn — a real race, not a design flaw this file
 * pretends doesn't exist.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { chromium, type BrowserContext, type Page } from "playwright";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import type { Asker, TurnScope } from "../../scope/types.js";
import { canAccessWorkspace } from "../../workspace/access.js";
import { ambientWorkspaceScope } from "../../workspace/scope.js";
import { openWorkspaceStore } from "../../workspace/store.js";
import type { Jid } from "../../transport/types.js";
import { browserProfileDir } from "./profile.js";

export const BROWSER_MCP_SERVER_NAME = "browser";

export const BROWSER_TOOL_NAMES = [
  "navigate",
  "read_page",
  "click",
  "type_text",
  "screenshot",
  "scroll",
  "press_key",
  "wait_for",
  "go_back",
  "select_option",
  "clear_browser_session",
] as const;

export interface BrowserToolServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

export interface BrowserToolServerInput {
  readonly db: Db;
  readonly callerJid: Jid;
  readonly asker: Asker;
  /** Where this turn is running — decides the ambient profile, exactly as
   * `tools/workspace/server.ts` uses it. Closed over, never a tool input. */
  readonly turn: TurnScope;
  readonly workspaceBaseDir: string;
  readonly workspaceQuotaBytes: number;
}

const MAX_PAGE_CHARS = 6_000;

function truncated(text: string): string {
  if (text.length <= MAX_PAGE_CHARS) return text;
  return `${text.slice(0, MAX_PAGE_CHARS)}\n\n[truncated — ${text.length - MAX_PAGE_CHARS} more characters not shown]`;
}

/** Never throws on a page with no readable body (a blank tab, a PDF viewer,
 * a page mid-navigation) — an empty read is a normal result here, not a
 * failure worth surfacing as one. */
async function readVisibleText(page: Page): Promise<string> {
  try {
    return await page.locator("body").innerText();
  } catch {
    return "";
  }
}

/**
 * Starts the server, or returns `null` if this asker cannot reach this
 * turn's ambient workspace at all (`canAccessWorkspace`) — mirrors
 * `tools/archive/server.ts`'s "the tool just doesn't exist this turn"
 * posture for a capability that isn't available, checked once here rather
 * than per call, since there is no cross-scope selector to re-check against.
 */
export async function startBrowserToolServer(
  input: BrowserToolServerInput,
): Promise<BrowserToolServerHandle | null> {
  const scope = ambientWorkspaceScope(input.turn);
  const allowed = await canAccessWorkspace(
    input.db,
    input.asker,
    input.turn,
    scope,
  );
  if (!allowed) return null;

  const profileDir = browserProfileDir(input.workspaceBaseDir, scope);
  const store = openWorkspaceStore(
    input.workspaceBaseDir,
    input.workspaceQuotaBytes,
    scope,
  );

  let context: BrowserContext | null = null;

  async function ensureContext(): Promise<
    { readonly ok: true; readonly context: BrowserContext } | { readonly ok: false; readonly message: string }
  > {
    if (context) return { ok: true, context };
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        headless: true,
      });
      return { ok: true, context };
    } catch {
      return {
        ok: false,
        message:
          "Couldn't open the browser for this workspace right now — it might already be in use elsewhere. Try again in a moment.",
      };
    }
  }

  async function currentPage(ctx: BrowserContext): Promise<Page> {
    const [first] = ctx.pages();
    return first ?? (await ctx.newPage());
  }

  /** The browser writes to its own profile outside `store.put`'s own quota
   * check (cookies/cache/local storage, not a file this server itself
   * writes), so nothing else here would ever refuse a browsing action for
   * being over quota — checked explicitly instead, reusing the same
   * `usageBytes()` the workspace's own quota enforcement already computes
   * (it walks the whole scope root, `.browser-profile` included). */
  async function refuseIfOverQuota(): Promise<string | null> {
    const usage = await store.usageBytes();
    if (usage < input.workspaceQuotaBytes) return null;
    return "This workspace is at its storage limit, so browsing is paused here. Something would need to be removed (or clear_browser_session run) first.";
  }

  const mcp = new McpServer({ name: BROWSER_MCP_SERVER_NAME, version: "1.0.0" });

  mcp.registerTool(
    "navigate" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Opens a URL in this conversation's own browser — a real, persistent browser profile " +
        "(cookies, logins, and history carry over between turns, the same as a person's own " +
        "browser). Returns the page's title and visible text. Use read_page afterwards if you " +
        "need the text again without navigating.",
      inputSchema: {
        url: z.string().min(1).describe("The URL to open, including https://."),
      },
    },
    async ({ url }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };

      const opened = await ensureContext();
      if (!opened.ok) return { content: [{ type: "text", text: opened.message }] };

      const page = await currentPage(opened.context);
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Couldn't load "${url}" — it may not exist, or took too long to respond. Nothing else happened.`,
            },
          ],
        };
      }
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: `${title}\n\n${truncated(text)}` }],
      };
    },
  );

  mcp.registerTool(
    "read_page" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Reads the title and visible text of the page currently open in this conversation's " +
        "browser, without navigating anywhere. Use navigate first if nothing has been opened yet.",
      inputSchema: {},
    },
    async () => {
      if (!context) {
        return {
          content: [
            {
              type: "text",
              text: "Nothing is open in this workspace's browser yet — use navigate first.",
            },
          ],
        };
      }
      const page = await currentPage(context);
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: `${title}\n\n${truncated(text)}` }],
      };
    },
  );

  mcp.registerTool(
    "click" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Clicks an element on the currently open page. selector is a Playwright-style selector — " +
        'a CSS selector, or text="Exact visible text" to click by visible label. Call read_page ' +
        "first to see what's actually on the page before guessing a selector.",
      inputSchema: {
        selector: z
          .string()
          .min(1)
          .describe('A CSS selector or a Playwright text selector, e.g. text="Sign in".'),
      },
    },
    async ({ selector }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      try {
        await page.click(selector, { timeout: 10_000 });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find or click "${selector}" on the current page. Try read_page to see what's actually there.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: "Done — clicked it." }] };
    },
  );

  mcp.registerTool(
    "type_text" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Types text into an input field on the currently open page. selector is a Playwright-style " +
        "CSS selector for the field. Call read_page first to see what's on the page.",
      inputSchema: {
        selector: z.string().min(1).describe("A CSS selector for the input field."),
        text: z.string().describe("The text to type into it."),
      },
    },
    async ({ selector, text }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      try {
        await page.fill(selector, text, { timeout: 10_000 });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find "${selector}" on the current page to type into. Try read_page to see what's actually there.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: "Done — typed it in." }] };
    },
  );

  mcp.registerTool(
    "screenshot" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Takes a screenshot of the currently open page and returns it as an image. Use this when " +
        "text alone doesn't answer the question — a layout, a chart, an image-heavy page, or " +
        "confirming what something actually looks like. Use navigate first if nothing is open yet.",
      inputSchema: {},
    },
    async () => {
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      let png: Buffer;
      try {
        png = await page.screenshot({ type: "png" });
      } catch {
        return {
          content: [
            { type: "text", text: "Couldn't capture a screenshot of the current page." },
          ],
        };
      }
      return {
        content: [
          { type: "image", data: png.toString("base64"), mimeType: "image/png" },
        ],
      };
    },
  );

  mcp.registerTool(
    "scroll" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Scrolls the currently open page. direction is 'down', 'up', 'top', or 'bottom'. Use this " +
        "to reach content below the fold that read_page's current view didn't show.",
      inputSchema: {
        direction: z
          .enum(["down", "up", "top", "bottom"])
          .describe("Which way to scroll."),
      },
    },
    async ({ direction }) => {
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      await page.evaluate((dir) => {
        if (dir === "top") window.scrollTo(0, 0);
        else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
        else window.scrollBy(0, dir === "down" ? window.innerHeight : -window.innerHeight);
      }, direction);
      const text = await readVisibleText(page);
      return {
        content: [
          {
            type: "text",
            text: `Scrolled ${direction}. Visible text now:\n\n${truncated(text)}`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "press_key" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Presses a single keyboard key on the currently open page — e.g. 'Enter' to submit a " +
        "search box after type_text, or 'Escape' to close a dialog. Use Playwright's own key " +
        'names (e.g. "Enter", "Tab", "Escape", "ArrowDown").',
      inputSchema: {
        key: z.string().min(1).describe('The key name, e.g. "Enter", "Tab", "Escape".'),
      },
    },
    async ({ key }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      try {
        await page.keyboard.press(key);
      } catch {
        return {
          content: [{ type: "text", text: `"${key}" isn't a recognised key name.` }],
        };
      }
      return { content: [{ type: "text", text: `Done — pressed ${key}.` }] };
    },
  );

  mcp.registerTool(
    "wait_for" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Waits for specific visible text to appear on the currently open page, up to 10 seconds — " +
        "use this after an action that loads content dynamically (a search, a form submit) before " +
        "reading the page, instead of guessing whether it's ready yet.",
      inputSchema: {
        text: z.string().min(1).describe("The visible text to wait for."),
      },
    },
    async ({ text }) => {
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      try {
        await page
          .getByText(text)
          .first()
          .waitFor({ state: "visible", timeout: 10_000 });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `"${text}" never showed up on the page within 10 seconds.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: `"${text}" appeared.` }] };
    },
  );

  mcp.registerTool(
    "go_back" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Goes back to the previously open page in this conversation's browser, like a browser's " +
        "back button. Returns the new page's title and visible text.",
      inputSchema: {},
    },
    async () => {
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      await page.goBack({ timeout: 15_000 }).catch(() => null);
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: `${title}\n\n${truncated(text)}` }],
      };
    },
  );

  mcp.registerTool(
    "select_option" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Chooses an option in a dropdown (<select>) element on the currently open page. selector " +
        "is a Playwright-style CSS selector for the dropdown; value is the option's value or " +
        "visible label. Call read_page first to see what's on the page.",
      inputSchema: {
        selector: z.string().min(1).describe("A CSS selector for the <select> element."),
        value: z.string().describe("The option's value or visible text to select."),
      },
    },
    async ({ selector, value }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      if (!context) {
        return {
          content: [
            { type: "text", text: "Nothing is open yet — use navigate first." },
          ],
        };
      }
      const page = await currentPage(context);
      try {
        await page.selectOption(selector, { label: value }).catch(() =>
          page.selectOption(selector, value),
        );
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find "${selector}" or the option "${value}" on the current page.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: `Done — selected "${value}".` }] };
    },
  );

  mcp.registerTool(
    "clear_browser_session" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Wipes this conversation's entire browser profile — every login, cookie, and saved site " +
        "state. Use this when someone wants to log out of everything, or the browser seems to be " +
        "in a bad state. This cannot be undone; the next time the browser is used, it starts " +
        "completely fresh.",
      inputSchema: {},
    },
    async () => {
      if (context) {
        await context.close().catch(() => {
          // Best-effort — the directory removal below is what actually
          // matters; a close failure here shouldn't block the wipe.
        });
        context = null;
      }
      await fs.rm(profileDir, { recursive: true, force: true });
      return {
        content: [
          {
            type: "text",
            text: "Done — cleared the browser session for this conversation. It'll start completely fresh next time, logged out of everything.",
          },
        ],
      };
    },
  );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  // Same upstream `exactOptionalPropertyTypes` mismatch as every other
  // self-authored server here — see `tools/memory/server.ts`'s comment.
  await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);

  const httpServer: HttpServer = createServer((req, res) => {
    void transport.handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    if (context) await (context as BrowserContext).close().catch(() => {});
    throw new Error(
      "startBrowserToolServer: failed to bind an ephemeral 127.0.0.1 port",
    );
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (context) {
        await (context as BrowserContext).close().catch(() => {
          // Logged by the caller (turn.ts's own close-failure posture);
          // a leaked browser process is a resource leak worth knowing
          // about, never a reason to fail an otherwise-successful turn.
        });
      }
    },
  };
}
