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
 * `screenshot`, `scroll`, `press_key`, `wait_for`, `go_back`, `go_forward`,
 * `select_option`, `hover`, `list_tabs`, `new_tab`, `switch_tab`,
 * `close_tab`, `save_page_text`, `upload_file`, `evaluate_js`,
 * `clear_browser_session`. Same
 * closed-over-identity discipline as every other self-authored server here
 * (`tools/memory/server.ts`'s header note on why that isn't optional), with
 * one real architectural difference from the rest: this is the one
 * primitive that manages a real, stateful external process (a Chromium
 * instance), not just a database/filesystem read or write.
 *
 * **Tool set built out in two passes, both against a real competitive
 * comparison** (OpenClaw, Nous Research's Hermes Agent, `vercel-labs/
 * agent-browser`, Microsoft's `@playwright/mcp` — all real, all verified
 * directly against their own docs/source, not recalled). First pass added
 * screenshot/scroll/press_key/wait_for/go_back/select_option — actions
 * present in every one of those four that the original navigate/read/
 * click/type/clear-session set couldn't express. **Second pass, per your
 * explicit "leave nothing" direction, closes the rest**: `go_forward`,
 * `hover`, tab management (`list_tabs`/`new_tab`/`switch_tab`/`close_tab`),
 * `upload_file`, and `evaluate_js` — every capability any of the four
 * compared systems has that Anya didn't. `evaluate_js` is the one tool
 * classified `"write"` **unconditionally**, even in a private scope where
 * every other read-tier tool is ungated — arbitrary JS is a materially
 * different capability from "one more browsing action" (it can bypass
 * every other tool's own boundary), so it gets the strictest gate this
 * codebase has, always, not the scope-dependent one everything else here
 * uses. `upload_file` reads its file from the caller's own ambient
 * filesystem workspace (`workspace/store.ts`'s `WorkspaceStore.get`),
 * never a bare host path — the same "no tool reaches outside its own
 * scope" rule as every other primitive here.
 *
 * **Third pass, 2026-08-20 — `save_page_text`, and it closes a real
 * functional hole rather than adding a nicety.** Every text-returning tool
 * here caps its result at `MAX_PAGE_CHARS`, which was previously a dead end:
 * anything past the cap was out of reach of every ordinary reading tool
 * (only `evaluate_js`, behind the strictest gate here, could get at it via
 * `document.body.innerText.slice(...)`), so "read that page and tell me what
 * it says" silently degraded to "read the first 6,000 characters" with the
 * model given no signal it held a fragment. Found while evaluating a real
 * request (pulling meeting notes off a hosted notes app) — the first page
 * actually tried rendered 9,212 characters, so the cap bit on an ordinary
 * page, immediately. `read_page` now takes `fromChar` and any slice that
 * isn't the whole page reports the page's true total, and `save_page_text`
 * writes the whole text into the scope's own workspace file. Classified
 * `"write"` (it writes a file) by the classifier's own fail-safe default,
 * which is the correct answer here rather than an accident of omission.
 *
 * The same pass had to fix `tools/workspace/server.ts`'s `read_file`, which
 * had the identical dead end one layer down (`MAX_FILE_CHARS`, 8,000, and no
 * offset) — so a page saved whole was still only readable back in its first
 * 8,000 characters, relocating the silent fragment rather than removing it.
 * Both now share `lib/text-slice.ts`, because two copies of this arithmetic
 * is precisely how that divergence arose in the first place.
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
import type { Logger } from "../../lib/logger.js";
import type { Asker, TurnScope } from "../../scope/types.js";
import { canAccessWorkspace } from "../../workspace/access.js";
import { ambientWorkspaceScope } from "../../workspace/scope.js";
import { openWorkspaceStore } from "../../workspace/store.js";
import type { Jid } from "../../transport/types.js";
import { sliceWithContinuation } from "../../lib/text-slice.js";
import { browserProfileDir, touchesReservedProfilePath } from "./profile.js";
import type { BrowserContextHandle, BrowserContextRegistry } from "./context-registry.js";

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
  "go_forward",
  "select_option",
  "hover",
  "list_tabs",
  "new_tab",
  "switch_tab",
  "close_tab",
  "save_page_text",
  "upload_file",
  "evaluate_js",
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
  readonly log: Logger;
  /** One real instance, constructed once at boot and shared across every
   * turn (`src/index.ts`) — never constructed per call. This is what keeps
   * a scope's Chromium context alive *across* turns instead of relaunching
   * it on every one; see `context-registry.ts`'s own header for the bug
   * this closes. Required, not optional, on purpose: an implicit
   * module-level default here would be exactly the kind of shared mutable
   * state this codebase's own DI convention exists to avoid. */
  readonly contextRegistry: BrowserContextRegistry;
}

/** Best-effort hostname-only extraction for logging — never the full URL
 * (which may carry a query string), per this codebase's PII posture. `null`
 * for a URL too malformed to parse at all. */
function hostnameOnly(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * How much page text one tool result may carry. Deliberately still a cap —
 * a tool result becomes model context, and a 200 KB page pasted whole would
 * blow the turn's budget and crowd out everything else.
 *
 * What changed on 2026-08-20 is what happens to the *rest*. This used to be
 * a dead end: text past the cap was replaced with a "[truncated]" note, and
 * no ordinary reading tool could reach it — only `evaluate_js`, behind the
 * strictest gate in this file, via something like
 * `document.body.innerText.slice(6000)`. So "read that page and tell me what
 * it says" silently became "read the first 6,000 characters" — and the
 * model, having no signal it was working from a fragment, reported the
 * fragment as the whole. Measured while evaluating a real request (pulling
 * meeting notes off a hosted notes app): the very first page tried rendered
 * 9,212 characters, so the cap bit immediately on an entirely ordinary page.
 *
 * Two ways out now, both additive:
 * - `read_page` takes `fromChar`, so the model can page through a long
 *   document deliberately, and any slice that isn't the whole page states
 *   the total length and exactly which slice it is.
 * - `save_page_text` writes the *whole* text to this scope's own workspace
 *   file, where `read_file` (which takes the same `fromChar`, for the same
 *   reason) and the rest of `tools/workspace/` can work on it without any of
 *   it passing through a tool result at all.
 */
const MAX_PAGE_CHARS = 6_000;

/**
 * Plain size cap for output that is *not* page text — an `evaluate_js`
 * result or an error message. Deliberately not `pageSlice`: that one tells
 * the reader to continue with `read_page`'s `fromChar` or reach for
 * `save_page_text`, and neither is meaningful advice for a script's return
 * value. There is no pagination story for these because there is no
 * underlying document to page through.
 */
function truncated(text: string): string {
  if (text.length <= MAX_PAGE_CHARS) return text;
  return `${text.slice(0, MAX_PAGE_CHARS)}\n\n[truncated — ${text.length - MAX_PAGE_CHARS} more characters not shown]`;
}

/**
 * One slice of page text, self-describing whenever it isn't the whole page.
 * The model is told the total size and its own offset rather than left to
 * infer either — the old "[truncated — N more characters]" note said how
 * much was missing but gave no way to ask for it, which is the part that
 * made it a trap. A page that fits in one slice comes back bare, since
 * there is nothing to say about it.
 *
 * The continuation advice carries a staleness warning, and that warning is
 * load-bearing rather than boilerplate: `readVisibleText` reads the *live*
 * page every call, so these offsets index into the page as it renders right
 * now. A lazy-loading page — the hosted notes app that motivated this is
 * exactly that shape — can insert content between two `read_page` calls,
 * after which the same offset points somewhere else and a naive resume
 * silently skips or repeats a span. Detecting that properly needs a
 * content token compared across calls; telling the reader is what's
 * affordable today, and is honest about the limit rather than hiding it.
 */
function pageSlice(text: string, fromChar: number): string {
  return sliceWithContinuation(text, fromChar, {
    maxChars: MAX_PAGE_CHARS,
    noun: "page",
    continueAdvice: (next) =>
      `call read_page again with fromChar: ${next} to continue, or use save_page_text to ` +
      `write the whole page to a workspace file instead. These offsets are into the page as ` +
      `it reads right now — if it changed in between (anything that loads as you scroll), ` +
      `start again from the beginning rather than trusting the offset.`,
  });
}

/**
 * A page read, ready to hand to the model: the title as a one-line header,
 * then the slice.
 *
 * The header is emitted **only for a slice that starts at 0**, and that is a
 * correctness requirement rather than tidiness. `pageSlice`'s offsets index
 * the page text alone, so putting the title on every slice splices it into
 * the middle of whatever a reader following those offsets reassembles —
 * `read_page`'s own description tells the model to keep calling with
 * `fromChar` "to keep reading", which is an instruction to concatenate.
 * Caught in review after this file's live test hit it twice and worked around
 * it in the test rather than here; the workaround was the tell.
 *
 * An empty slice is reported rather than returned bare. Dropping the header
 * for a continuation slice meant a page with no readable text — a blank tab,
 * a PDF viewer, a page mid-navigation, all named as normal by
 * `readVisibleText` below — came back from `read_page(fromChar: 6000)` as a
 * completely empty tool result: no title, no note, no error. That happens for
 * real when a page redirects or route-swaps between two slices of the same
 * paging loop. It is the same empty-result dead end `save_page_text` and
 * workspace `read_file` each already guard against, so it gets the same
 * treatment.
 *
 * The **title still comes through** on such a page, which the first version
 * of that guard got wrong by returning a bare sentence. `navigate`,
 * `go_back` and `go_forward` all read at offset 0, and all three promise the
 * page's title — so a titled page with an empty body (an unhydrated SPA
 * shell, a PDF viewer) silently stopped saying where the model had landed.
 * `go_back`/`go_forward` are the sharp end: unlike `navigate` there is no URL
 * the model supplied itself to fall back on.
 *
 * An empty slice can only mean empty *text* — never a legitimate end-of-page
 * offset — because `sliceWithContinuation` returns bare only on its
 * `total <= maxChars && start === 0` path, and every other path appends a
 * note. So a page whose length is an exact multiple of the cap still reports
 * "this is the end of the page" rather than this message. Verified by
 * measurement, since the opposite would be a plausible and silent regression.
 */
function pageRead(title: string, text: string, fromChar: number): string {
  const slice = pageSlice(text, fromChar);
  if (slice.length === 0) {
    if (fromChar > 0) {
      return "There's no page text at that offset — the page may have changed since the last read. Try reading it again from the beginning.";
    }
    const note = "That page has no readable text right now.";
    return title.length > 0 ? `${title}\n\n${note}` : note;
  }
  return fromChar > 0 ? slice : `${title}\n\n${slice}`;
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
  const { log, callerJid } = input;
  const scope = ambientWorkspaceScope(input.turn);
  const allowed = await canAccessWorkspace(input.db, input.asker, input.turn, scope);
  if (!allowed) return null;

  const profileDir = browserProfileDir(input.workspaceBaseDir, scope);
  const store = openWorkspaceStore(input.workspaceBaseDir, input.workspaceQuotaBytes, scope);

  // Backed by `input.contextRegistry` (2026-08-22) rather than a plain local
  // `context` variable — see `context-registry.ts`'s own header for the real
  // per-turn-teardown bug this closes. `activeHandle` is this turn's own
  // reference to whichever registry entry `ensureContext()` last acquired;
  // its tab index is read/written through `getActiveTabIndex`/
  // `setActiveTabIndex` below rather than a plain local, since the index
  // itself now lives in the registry entry (persisted across turns) and not
  // in this one call's own closure.
  let activeHandle: BrowserContextHandle | null = null;

  /** Which of `context.pages()` subsequent tool calls act on. Explicit
   * rather than "always the first page," now that `new_tab`/`switch_tab`/
   * `close_tab` make more than one page a real, addressable state instead
   * of an edge case — a bare index into the live array rather than a page
   * handle, since Playwright's own `pages()` order is stable across calls
   * within one context. Delegates to `activeHandle` (which persists across
   * turns via the registry) rather than a local variable of its own. */
  function getActiveTabIndex(): number {
    return activeHandle?.getActiveTabIndex() ?? 0;
  }
  function setActiveTabIndex(index: number): void {
    activeHandle?.setActiveTabIndex(index);
  }

  /** For read-tier tools (`read_page`, `list_tabs`, ...), which correctly
   * never auto-launch a browser — reading from nothing makes no sense — but
   * must still see a context a *previous* turn left alive via the registry,
   * not only one this turn's own `ensureContext()` already created. Caches
   * the result into `activeHandle` too, so a later write-tier call in the
   * same turn (`ensureContext()`) reuses it rather than re-querying the
   * registry. */
  function existingContext(): BrowserContext | null {
    if (!activeHandle) activeHandle = input.contextRegistry.peek(profileDir);
    return activeHandle?.context ?? null;
  }

  async function ensureContext(): Promise<
    | { readonly ok: true; readonly context: BrowserContext }
    | { readonly ok: false; readonly message: string }
  > {
    if (activeHandle) return { ok: true, context: activeHandle.context };
    try {
      const acquired = await input.contextRegistry.acquire(profileDir, () =>
        chromium.launchPersistentContext(profileDir, { headless: true }),
      );
      if ("refusedAtCapacity" in acquired) {
        log.warn(
          { senderJid: callerJid, scopeKind: scope.kind },
          "browser: refused to open a new Chromium context, too many are already live",
        );
        return {
          ok: false,
          message:
            "Too many browser sessions are already open across other conversations right now — try again in a few minutes once one of them goes idle.",
        };
      }
      activeHandle = acquired;
      return { ok: true, context: acquired.context };
    } catch (err: unknown) {
      log.error(
        { err, senderJid: callerJid, scopeKind: scope.kind },
        "browser: failed to launch the persistent Chromium profile — likely a concurrent lock",
      );
      return {
        ok: false,
        message:
          "Couldn't open the browser for this workspace right now — it might already be in use elsewhere. Try again in a moment.",
      };
    }
  }

  /** The active tab, falling back to the first page (or a fresh one) if
   * `activeTabIndex` is out of range — e.g. the active tab was just closed. */
  async function currentPage(ctx: BrowserContext): Promise<Page> {
    const pages = ctx.pages();
    const active = pages[getActiveTabIndex()];
    if (active) return active;
    setActiveTabIndex(0);
    const [first] = pages;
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

  const mcp = new McpServer({
    name: BROWSER_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  mcp.registerTool(
    "navigate" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Opens a URL in this conversation's own browser — a real, persistent browser profile " +
        "(cookies, logins, and history carry over between turns, the same as a person's own " +
        "browser). Returns the page's title and its text — for a long page, the first slice of " +
        "it, with a note saying how to read the rest. Use read_page afterwards to continue " +
        "through a long page (its fromChar offset) or to re-read without navigating.",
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
        await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid, hostname: hostnameOnly(url) },
          "browser: navigate failed to load the requested URL",
        );
        return {
          content: [
            {
              type: "text",
              text: `Couldn't load "${url}" — it may not exist, or took too long to respond. Nothing else happened.`,
            },
          ],
        };
      }
      log.info(
        { senderJid: callerJid, hostname: hostnameOnly(url) },
        "browser: navigate loaded a page",
      );
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: pageRead(title, text, 0) }],
      };
    },
  );

  mcp.registerTool(
    "read_page" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Reads the text of the page currently open in this conversation's browser, without " +
        "navigating anywhere (the title comes with the first slice only). Use navigate " +
        "first if nothing has been opened yet. " +
        "A page short enough to fit comes back whole. A longer one comes back one slice at a " +
        "time, and those slices say how many characters the page has in total and which slice " +
        "you got, so call this again with fromChar set to where the last slice ended to keep " +
        "reading. Offsets are into the page as it reads right now — if it changed in between, " +
        "start from the beginning. If you need the whole thing rather than a look at part of it, " +
        "save_page_text writes it to a file instead — better for anything you intend to quote or " +
        "work through in full.",
      inputSchema: {
        fromChar: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Character offset to start reading from. Omit for the start of the page. Use the end " +
              "offset the previous result reported to continue where you left off.",
          ),
      },
    },
    async ({ fromChar }) => {
      const context = existingContext();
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
        content: [
          {
            type: "text",
            text: pageRead(title, text, fromChar ?? 0),
          },
        ],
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page.click(selector, { timeout: 10_000 });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: click couldn't find or click the requested selector",
        );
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page.fill(selector, text, { timeout: 10_000 });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: type_text couldn't find the requested input field",
        );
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      let png: Buffer;
      try {
        png = await page.screenshot({ type: "png" });
      } catch (err: unknown) {
        log.warn(
          { err, senderJid: callerJid },
          "browser: screenshot failed to capture the current page",
        );
        return {
          content: [
            {
              type: "text",
              text: "Couldn't capture a screenshot of the current page.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "image",
            data: png.toString("base64"),
            mimeType: "image/png",
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "scroll" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Scrolls the currently open page. direction is 'down', 'up', 'top', or 'bottom'. This is " +
        "NOT how you read past a size limit — read_page reads the whole document, not just what is " +
        "on screen, so page through it with fromChar instead. Scroll only when a page loads more " +
        "content as you go; clicking and typing already scroll their own target into view.",
      inputSchema: {
        direction: z.enum(["down", "up", "top", "bottom"]).describe("Which way to scroll."),
      },
    },
    async ({ direction }) => {
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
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
            text: `Scrolled ${direction}. The page reads as follows — unchanged from before unless this page loads content as you scroll, which is normal:\n\n${pageSlice(text, 0)}`,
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page.keyboard.press(key);
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid, key },
          "browser: press_key rejected an unrecognised key name",
        );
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page.getByText(text).first().waitFor({ state: "visible", timeout: 10_000 });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: wait_for timed out before the requested text appeared",
        );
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      await page.goBack({ timeout: 15_000 }).catch(() => null);
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: pageRead(title, text, 0) }],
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
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page
          .selectOption(selector, { label: value })
          .catch(() => page.selectOption(selector, value));
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: select_option couldn't find the requested dropdown or option",
        );
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find "${selector}" or the option "${value}" on the current page.`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `Done — selected "${value}".` }],
      };
    },
  );

  mcp.registerTool(
    "go_forward" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Goes forward again after a go_back, like a browser's forward button. No-op if there's " +
        "nowhere to go forward to. Returns the resulting page's title and visible text.",
      inputSchema: {},
    },
    async () => {
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      await page.goForward({ timeout: 15_000 }).catch(() => null);
      const title = await page.title();
      const text = await readVisibleText(page);
      return {
        content: [{ type: "text", text: pageRead(title, text, 0) }],
      };
    },
  );

  mcp.registerTool(
    "hover" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Hovers the mouse over an element on the currently open page, without clicking — use this " +
        "for hover-triggered menus or tooltips. Call read_page first to see what's on the page.",
      inputSchema: {
        selector: z.string().min(1).describe("A CSS selector or a Playwright text selector."),
      },
    },
    async ({ selector }) => {
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      try {
        await page.hover(selector, { timeout: 10_000 });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: hover couldn't find the requested selector",
        );
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find "${selector}" on the current page to hover over.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: "Done — hovering over it." }] };
    },
  );

  mcp.registerTool(
    "list_tabs" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Lists every tab currently open in this conversation's browser, with each one's title, " +
        "URL, and whether it's the active tab that other tools act on.",
      inputSchema: {},
    },
    async () => {
      const context = existingContext();
      if (!context) {
        return { content: [{ type: "text", text: "No browser is open yet." }] };
      }
      const pages = context.pages();
      if (pages.length === 0) {
        return { content: [{ type: "text", text: "No tabs are open." }] };
      }
      const lines = await Promise.all(
        pages.map(async (p, i) => {
          const title = await p.title().catch(() => "(untitled)");
          const marker = i === getActiveTabIndex() ? " (active)" : "";
          return `${i}. ${title} — ${p.url()}${marker}`;
        }),
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  mcp.registerTool(
    "new_tab" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Opens a new tab in this conversation's browser, optionally navigating it to a URL right " +
        "away, and makes it the active tab other tools act on.",
      inputSchema: {
        url: z.string().optional().describe("A URL to open in the new tab, if any."),
      },
    },
    async ({ url }) => {
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      const opened = await ensureContext();
      if (!opened.ok) return { content: [{ type: "text", text: opened.message }] };

      const page = await opened.context.newPage();
      setActiveTabIndex(opened.context.pages().length - 1);
      if (url) {
        try {
          await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 15_000,
          });
        } catch (err: unknown) {
          log.debug(
            { err, senderJid: callerJid, hostname: hostnameOnly(url) },
            "browser: new_tab opened a tab but failed to load its initial URL",
          );
          return {
            content: [
              {
                type: "text",
                text: `Opened a new tab, but couldn't load "${url}" in it.`,
              },
            ],
          };
        }
      }
      log.info(
        { senderJid: callerJid, tabIndex: getActiveTabIndex() },
        "browser: new_tab opened a tab",
      );
      return {
        content: [
          {
            type: "text",
            text: `Done — opened tab ${getActiveTabIndex()}${url ? ` at ${url}` : ""}, now active.`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "switch_tab" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Makes a specific already-open tab the active one other tools act on. Use list_tabs first " +
        "to see the index of each open tab.",
      inputSchema: {
        index: z.number().int().min(0).describe("The tab's index, from list_tabs."),
      },
    },
    async ({ index }) => {
      const context = existingContext();
      if (!context || !context.pages()[index]) {
        return {
          content: [
            {
              type: "text",
              text: "There's no open tab at that index — check list_tabs.",
            },
          ],
        };
      }
      setActiveTabIndex(index);
      return {
        content: [{ type: "text", text: `Done — switched to tab ${index}.` }],
      };
    },
  );

  mcp.registerTool(
    "close_tab" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Closes a specific open tab. Use list_tabs first to see the index of each open tab. If " +
        "the active tab is closed, another open tab (or a fresh blank one) becomes active.",
      inputSchema: {
        index: z.number().int().min(0).describe("The tab's index, from list_tabs."),
      },
    },
    async ({ index }) => {
      const context = existingContext();
      if (!context || !context.pages()[index]) {
        return {
          content: [
            {
              type: "text",
              text: "There's no open tab at that index — check list_tabs.",
            },
          ],
        };
      }
      await context.pages()[index]?.close();
      // Found in review 2026-08-14: closing a tab shifts every
      // higher-indexed tab down by one in Playwright's own `pages()`
      // array, but this previously only reset `activeTabIndex` to 0 when
      // it fell fully out of range — leaving it silently pointing at the
      // *wrong* tab whenever a lower-indexed tab was closed while a
      // different tab was active (e.g. tabs [0,1,2], active=1,
      // close_tab({index:0}) used to leave activeTabIndex=1, which is now
      // the *old* tab 2 — no error, no signal, just a wrong-tab click next).
      const activeTabIndex = getActiveTabIndex();
      if (index < activeTabIndex) {
        setActiveTabIndex(activeTabIndex - 1);
      } else if (index === activeTabIndex) {
        setActiveTabIndex(0);
      }
      const newLength = context.pages().length;
      if (getActiveTabIndex() >= newLength) {
        setActiveTabIndex(Math.max(newLength - 1, 0));
      }
      return {
        content: [{ type: "text", text: `Done — closed tab ${index}.` }],
      };
    },
  );

  mcp.registerTool(
    "save_page_text" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Writes the FULL visible text of the currently open page to a file in this " +
        "conversation's own workspace, and returns only a short confirmation plus the first few " +
        "lines. Use this instead of read_page whenever you need the whole page rather than a look " +
        "at part of it — a long article, a full transcript, a set of notes you intend to quote. " +
        "Afterwards read_file can work through it in pieces the same way — it takes the same " +
        "fromChar offset — so nothing is stranded by a size limit. Copy values out of the saved " +
        "file exactly; never retype them from memory.",
      inputSchema: {
        workspacePath: z
          .string()
          .min(1)
          .describe(
            "Where to write it inside this conversation's own workspace, e.g. " +
              '"notes/standup-2026-08-20.txt". Not a path on any real computer.',
          ),
      },
    },
    async ({ workspacePath }) => {
      // Same guard, same ordering, and for the same reason as
      // `upload_file`, which is registered further down this file: `store.put` knows nothing about the reserved browser-profile
      // subdirectory, so without this a path like
      // `.browser-profile/Default/Cookies` would let this tool *overwrite*
      // the live session's own cookie store — the write-side mirror of the
      // read-side hole review caught there. Checked before quota and before
      // the context check, so a reserved path never reaches the store.
      if (touchesReservedProfilePath(workspacePath)) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      const context = existingContext();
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
      if (text.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "That page has no readable text to save — nothing was written.",
            },
          ],
        };
      }
      const body = `${title}\n\n${text}`;
      try {
        await store.put(workspacePath, Buffer.from(body, "utf8"));
      } catch (err: unknown) {
        log.warn(
          { err, senderJid: callerJid, chars: body.length },
          "browser: save_page_text could not write to this workspace",
        );
        return {
          content: [
            {
              type: "text",
              text: "Couldn't save the page to this workspace — nothing was written.",
            },
          ],
        };
      }
      log.info(
        { senderJid: callerJid, chars: body.length },
        "browser: saved full page text to the workspace",
      );
      const preview = body.slice(0, 400);
      return {
        content: [
          {
            type: "text",
            text:
              `Saved the full page (${body.length} characters) to "${workspacePath}" in this ` +
              `conversation's workspace. It starts:\n\n${preview}${
                body.length > preview.length ? "\n\n[…rest is in the file]" : ""
              }`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    "upload_file" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Uploads a file from this conversation's own workspace (see the workspace tools' " +
        "write_file/list_files) into a file-input field on the currently open page. workspacePath " +
        "is a path within this conversation's own workspace, not a path on any real computer.",
      inputSchema: {
        selector: z.string().min(1).describe("A CSS selector for the file-input element."),
        workspacePath: z
          .string()
          .min(1)
          .describe("The file's path within this conversation's own workspace."),
      },
    },
    async ({ selector, workspacePath }) => {
      // Found in review (Greptile, 2026-08-14): this tool reads through the
      // raw `WorkspaceStore.get`, which has no concept of the reserved
      // browser-profile subdirectory (that guard previously existed only in
      // `tools/workspace/server.ts`, a different file) — a path like
      // `.browser-profile/Default/Cookies` sailed straight through and
      // would have uploaded the live session's real cookies/auth state to
      // whatever page is open. Checked first, before the quota/context
      // checks below, so a reserved-path attempt never even reaches
      // `store.get`.
      if (touchesReservedProfilePath(workspacePath)) {
        return {
          content: [
            {
              type: "text",
              text: "That path isn't part of this workspace's files.",
            },
          ],
        };
      }
      const quotaRefusal = await refuseIfOverQuota();
      if (quotaRefusal) return { content: [{ type: "text", text: quotaRefusal }] };
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      let data: Buffer | null;
      try {
        data = await store.get(workspacePath);
      } catch (err: unknown) {
        log.warn(
          { err, senderJid: callerJid },
          "browser: upload_file rejected a path outside this workspace's root",
        );
        return {
          content: [
            {
              type: "text",
              text: "That path isn't valid for this workspace, so nothing was uploaded.",
            },
          ],
        };
      }
      if (data === null) {
        return {
          content: [
            {
              type: "text",
              text: "There's no file at that path in this workspace.",
            },
          ],
        };
      }
      const page = await currentPage(context);
      const fileName = workspacePath.split("/").pop() ?? "file";
      try {
        await page.setInputFiles(selector, {
          name: fileName,
          mimeType: "application/octet-stream",
          buffer: data,
        });
      } catch (err: unknown) {
        log.debug(
          { err, senderJid: callerJid },
          "browser: upload_file couldn't find the requested file-input selector",
        );
        return {
          content: [
            {
              type: "text",
              text: `Couldn't find "${selector}" on the current page to upload into.`,
            },
          ],
        };
      }
      log.info(
        { senderJid: callerJid, bytes: data.length },
        "browser: upload_file uploaded a file into a page input",
      );
      return {
        content: [{ type: "text", text: `Done — uploaded ${fileName}.` }],
      };
    },
  );

  mcp.registerTool(
    "evaluate_js" satisfies (typeof BROWSER_TOOL_NAMES)[number],
    {
      description:
        "Runs a JavaScript expression in the currently open page and returns its result. Only use " +
        "this when nothing else here can do what's needed — it can do anything the other tools " +
        "can and more, so it always needs confirmation first, in every scope. Example: " +
        "\"document.querySelectorAll('a').length\".",
      inputSchema: {
        code: z.string().min(1).describe("A JavaScript expression to evaluate on the page."),
      },
    },
    async ({ code }) => {
      const context = existingContext();
      if (!context) {
        return {
          content: [{ type: "text", text: "Nothing is open yet — use navigate first." }],
        };
      }
      const page = await currentPage(context);
      let result: unknown;
      try {
        result = await page.evaluate(code);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(
          { err, senderJid: callerJid },
          "browser: evaluate_js threw while running the caller's script",
        );
        return {
          content: [{ type: "text", text: `That failed to run: ${truncated(message)}` }],
        };
      }
      log.info(
        { senderJid: callerJid },
        "browser: evaluate_js ran — the one unconditionally-gated primitive here",
      );
      const rendered =
        typeof result === "string" ? result : (JSON.stringify(result) ?? String(result));
      return { content: [{ type: "text", text: truncated(rendered) }] };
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
      // Evicts (and closes) the *registry's* entry — a real wipe must not
      // leave a live process still holding open the very state about to be
      // deleted from disk, even though it now, since 2026-08-22, outlives
      // any one turn. `activeHandle` is this turn's own reference to it, so
      // it's forgotten here too rather than left pointing at a context that
      // no longer exists.
      await input.contextRegistry.evict(profileDir);
      activeHandle = null;
      await fs.rm(profileDir, { recursive: true, force: true });
      log.info(
        { senderJid: callerJid, scopeKind: scope.kind },
        "browser: clear_browser_session wiped this scope's browser profile",
      );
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
    void transport.handleRequest(req, res).catch((err: unknown) => {
      log.error({ err, senderJid: callerJid }, "browser: MCP request handling failed");
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    // The Chromium context itself (if one was acquired above) is
    // deliberately left alone here — it belongs to the registry, not this
    // one failed call, and evicting it over an unrelated port-bind failure
    // would kill a perfectly healthy, possibly-shared context for no
    // reason connected to it.
    throw new Error("startBrowserToolServer: failed to bind an ephemeral 127.0.0.1 port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      // 2026-08-22: this used to also close the underlying Chromium
      // context — the exact bug `context-registry.ts`'s own header
      // describes in full. Only this turn's own MCP transport/HTTP
      // listener is this call's to close; the browser context now
      // outlives it on purpose, governed by the registry's own idle
      // timeout (or an explicit `clear_browser_session`), not by this
      // turn ending.
      await transport.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
