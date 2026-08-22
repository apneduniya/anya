/**
 * A live Chromium `BrowserContext` per scope, kept alive **across turns**
 * rather than torn down at the end of every one — added 2026-08-22 to close
 * a real, live-verified bug.
 *
 * `startBrowserToolServer` used to own a `context` variable scoped to a
 * single call, and `turn.ts` closed the returned handle unconditionally at
 * the end of every turn (`ADR 0011 §1`: one fresh session per turn). Since
 * `startBrowserToolServer` is itself called fresh every turn, that meant a
 * brand-new Chromium process launched, and the previous one was killed,
 * *on every single turn that touched the browser* — confirmed directly
 * against production `journalctl`, not assumed: six distinct
 * `chromium_headless_` process launches (visible as six separate
 * `dbus-daemon` "Activating via systemd" lines, one new D-Bus connection id
 * per launch) inside one real 15-minute DM.
 *
 * That collides head-on with the write-confirmation gate (`agent/
 * permissions.ts`): any browser action that needs a human's "yes"
 * (`evaluate_js`, `click`, `type_text`, ...) necessarily spans at least two
 * turns — the turn that asks, and the turn that receives the reply and
 * actually runs it. By the time "yes" arrived, the tab it was meant to act
 * on no longer existed, because the *previous* turn's `close()` had already
 * killed it. This is the real, root cause of the "the browser tab keeps
 * closing" report: never a Chromium crash (production logs show zero OOM
 * kills, memory holding at 31-37% throughout, and every `navigate` call
 * succeeding) and never OS-level flakiness — a deliberate per-turn teardown
 * policy that happened to be correct for every *other* self-authored tool
 * server here (`tools/memory/`, `tools/workspace/`, ...) because those are
 * thin wrappers over Postgres with no in-process state that matters across
 * a turn boundary. The browser primitive is the one tool server that
 * genuinely owns a stateful, external, non-resumable resource, and needed
 * its own lifecycle rule rather than sharing the others'.
 *
 * This registry is that rule: one live `BrowserContext` per scope,
 * addressed by `browserProfileDir`'s own path (already scope-unique — see
 * `profile.ts`), surviving until either an idle timeout closes it
 * (`config.browser.idleTimeoutMinutes` — deliberately set well past
 * `agent/confirmation.ts`'s own 10-minute confirmation window, so a
 * still-open confirmation is never the reason a context disappears) or
 * something explicitly evicts it (`clear_browser_session`, or a test
 * proving on-disk-not-in-memory persistence). `startBrowserToolServer`'s own
 * returned `close()` now only tears down that turn's MCP transport/HTTP
 * listener — the network plumbing — never the underlying browser.
 *
 * A factory, not a bare module-level singleton, for the same reason
 * `db`/`clock` are constructor parameters everywhere else in this codebase
 * (`agents/conventions/typescript.md`): `src/index.ts` constructs exactly
 * one real instance at boot and closes it on graceful shutdown; each live
 * test constructs its own, so one test's leaked Chromium process can never
 * bleed into another's.
 */
import type { BrowserContext } from "playwright";
import type { Logger } from "../../lib/logger.js";
import type { Clock } from "../../lib/time.js";

export interface BrowserContextHandle {
  readonly context: BrowserContext;
  getActiveTabIndex(): number;
  setActiveTabIndex(index: number): void;
}

export interface BrowserContextRegistry {
  /**
   * Returns the live entry for `key` if one exists, launching a fresh one
   * via `launch()` otherwise. Every call — hit or miss — resets the idle
   * timer for `key`, since a call is, by definition, real activity.
   *
   * Refuses with a `null` when launching a *new* context would exceed
   * `maxConcurrentContexts` — this never blocks reusing an existing entry,
   * only opening an additional one.
   */
  acquire(
    key: string,
    launch: () => Promise<BrowserContext>,
  ): Promise<BrowserContextHandle | { readonly refusedAtCapacity: true }>;
  /**
   * The live entry for `key` if one already exists, without ever launching
   * one — the non-mutating half of `acquire`. What a read-tier tool
   * (`read_page`, `list_tabs`, ...) checks: those tools correctly refuse to
   * auto-launch a browser just to read from nothing, but must still see a
   * context a *previous* turn left alive, not just one this turn itself
   * created — the exact gap that made "read_page" say "nothing is open, use
   * navigate first" even when a real tab from a moment ago was still there,
   * before this registry existed to let it persist that long in the first
   * place. Also touches the entry's idle timer, same as `acquire`, since a
   * read is real activity too.
   */
  peek(key: string): BrowserContextHandle | null;
  /** Closes and forgets `key`'s entry, if any. Used by `clear_browser_session`
   * (a real wipe must not leave a live process holding the very state being
   * wiped) and by any test that needs to prove disk persistence across two
   * genuinely separate launches rather than one process being quietly
   * reused. */
  evict(key: string): Promise<void>;
  /**
   * Closes and forgets every entry, *without* stopping the idle reaper —
   * this registry instance is still usable afterward. Real test hygiene,
   * not a production code path: a fast test file's dozens of `it()` blocks
   * each finish in milliseconds, far faster than any production-scale idle
   * timeout (tens of minutes) would ever fire, so without an explicit reset
   * between tests a real run leaves dozens of genuine Chromium processes
   * alive on the dev machine simultaneously — found live, running this
   * file's own test suite, as real `launchPersistentContext` failures
   * ("might already be in use elsewhere") once enough of them piled up.
   * `afterEach` calling this is what restores each test's own independence.
   */
  evictAll(): Promise<void>;
  /** `evictAll()` plus stopping the idle reaper for good — this registry
   * instance is not usable afterward. Process shutdown (`src/index.ts`),
   * and a test file's own final `afterAll`. */
  closeAll(): Promise<void>;
  /** How many live entries exist right now — the one thing `acquire`'s
   * capacity check needs from the outside, and useful for a test asserting
   * an idle-evicted entry is actually gone rather than just unreachable. */
  size(): number;
}

export interface BrowserContextRegistryDeps {
  readonly clock: Clock;
  readonly log: Logger;
  readonly idleTimeoutMs: number;
  readonly maxConcurrentContexts: number;
  /** How often the idle reaper sweeps for expired entries. Not exposed as
   * user config — this is an internal implementation cadence, not a
   * decision an operator needs to make, unlike `idleTimeoutMs` itself.
   * Defaults to a minute, comfortably fine-grained against a timeout
   * measured in tens of minutes. */
  readonly reapIntervalMs?: number;
}

interface Entry {
  context: BrowserContext;
  activeTabIndex: number;
  lastActivityAt: number;
}

export function createBrowserContextRegistry(
  deps: BrowserContextRegistryDeps,
): BrowserContextRegistry {
  const entries = new Map<string, Entry>();

  function touch(key: string): void {
    const entry = entries.get(key);
    if (entry) entry.lastActivityAt = deps.clock().getTime();
  }

  async function removeAndClose(key: string, entry: Entry): Promise<void> {
    entries.delete(key);
    await entry.context.close().catch((err: unknown) => {
      deps.log.warn({ err, key }, "browser: failed to close a context being evicted");
    });
  }

  const reapInterval = setInterval(() => {
    const now = deps.clock().getTime();
    for (const [key, entry] of entries) {
      if (now - entry.lastActivityAt >= deps.idleTimeoutMs) {
        deps.log.info(
          { key, idleForMs: now - entry.lastActivityAt },
          "browser: idle-evicting a scope's Chromium context",
        );
        void removeAndClose(key, entry);
      }
    }
  }, deps.reapIntervalMs ?? 60_000);
  // Never let this interval keep the process alive on its own — the same
  // convention every other background interval in this codebase follows
  // (`scheduler/tick.ts`'s own poller, `identity/sync.ts`'s participant
  // sync). A leaked timer keeping `src/index.ts` from exiting on shutdown
  // would be a worse bug than the one this file exists to fix.
  reapInterval.unref();

  function toHandle(entry: Entry): BrowserContextHandle {
    return {
      context: entry.context,
      getActiveTabIndex: () => entry.activeTabIndex,
      setActiveTabIndex: (index) => {
        entry.activeTabIndex = index;
      },
    };
  }

  async function evictAll(): Promise<void> {
    const all = [...entries.entries()];
    entries.clear();
    await Promise.all(
      all.map(([key, entry]) =>
        entry.context.close().catch((err: unknown) => {
          deps.log.warn({ err, key }, "browser: failed to close a context during reset");
        }),
      ),
    );
  }

  return {
    async acquire(key, launch) {
      const existing = entries.get(key);
      if (existing) {
        touch(key);
        return toHandle(existing);
      }

      if (entries.size >= deps.maxConcurrentContexts) {
        return { refusedAtCapacity: true };
      }

      const context = await launch();
      const entry: Entry = { context, activeTabIndex: 0, lastActivityAt: deps.clock().getTime() };
      entries.set(key, entry);
      // A context can die on its own (the underlying Chromium process
      // crashing, or being killed out-of-band) without anything here ever
      // calling `close()` — without this listener, a dead entry would sit
      // in the map forever, and every later `acquire` for this key would
      // hand back a `BrowserContext` every subsequent call fails against,
      // rather than transparently relaunching.
      context.on("close", () => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      return toHandle(entry);
    },

    peek(key) {
      const existing = entries.get(key);
      if (!existing) return null;
      touch(key);
      return toHandle(existing);
    },

    async evict(key) {
      const entry = entries.get(key);
      if (entry) await removeAndClose(key, entry);
    },

    evictAll,

    async closeAll() {
      clearInterval(reapInterval);
      await evictAll();
    },

    size() {
      return entries.size;
    },
  };
}
