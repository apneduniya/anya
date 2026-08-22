/**
 * `createPipedreamAccountSource`'s self-heal behavior, against real
 * Postgres — this exact ~90-line block took four separate review rounds to
 * get right (a same-turn race, no timeout, a cooldown that blocked its own
 * re-read, a sequential-loop latency regression, and finally an awaited
 * version that itself added up to 4s of real per-turn latency before being
 * rewritten fire-and-forget) with **zero** test coverage across every one
 * of those rounds. This file closes that gap for the one invariant that
 * actually matters after the last rewrite: self-heal must never make
 * `resolveSessionTools` wait on a real network call.
 *
 * Pipedream itself is faked (`refreshAppToolCache`/`mintToken` are
 * injected — see `account-source.ts`'s own header on why), so this needs
 * no real Pipedream account and makes no network calls; only the database
 * is real.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/index.js";
import { connect, type DbHandle } from "../../db/index.js";
import {
  contacts,
  organizations,
  pipedreamConnections,
  pipedreamToolCache,
} from "../../db/schema.js";
import { createLogger } from "../../lib/logger.js";
import { toJid } from "../../transport/jid.js";
import type { Jid } from "../../transport/types.js";
import { createPipedreamAccountSource } from "./account-source.js";
import { replaceToolCache } from "./repository.js";

const testLog = createLogger({ level: "silent", pretty: false });
const config = loadConfig();
let handle: DbHandle;

const ORG_SLUG = `account-source-heal-${randomUUID().slice(0, 8)}`;
let organizationId: string;
const connectorJid = toJid("919876500401@s.whatsapp.net");
const appSlug = `test-heal-app-${randomUUID().slice(0, 8)}`;

const pipedreamConfig = {
  clientId: "fake-client-id",
  clientSecret: "fake-client-secret",
  projectId: "proj_fake",
  environment: "development" as const,
};

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: connectorJid })
    .onConflictDoNothing({ target: contacts.jid });

  const [org] = await handle.db
    .insert(organizations)
    .values({ slug: ORG_SLUG, name: "Account Source Heal Fixture" })
    .returning({ id: organizations.id });
  if (!org) throw new Error("fixture organization insert returned no row");
  organizationId = org.id;

  await handle.db.insert(pipedreamConnections).values({ organizationId, appSlug, connectorJid });
  // Deliberately no pipedream_tool_cache row for this appSlug — the whole
  // point of this fixture is to start from the "empty cache" state.
});

afterAll(async () => {
  await handle.db.delete(pipedreamToolCache).where(eq(pipedreamToolCache.appSlug, appSlug));
  await handle.db
    .delete(pipedreamConnections)
    .where(eq(pipedreamConnections.organizationId, organizationId));
  await handle.db.delete(organizations).where(eq(organizations.id, organizationId));
  await handle.close();
});

const asker = {
  jid: connectorJid,
  isOrganiser: false,
  groupJids: new Set<Jid>(),
  roleTierIds: new Set<string>(),
};
const dmTurn = { kind: "dm" as const, peerJid: connectorJid };

describe("createPipedreamAccountSource self-heal", () => {
  it("returns without waiting on the background refresh, which still lands the cache moments later", async () => {
    // Measured directly against the real DB this test runs against:
    // everything *around* the fake refresh (loadActiveConnections,
    // loadCachedTools, loadConnectionScopes — all real, remote Postgres
    // round trips, not local) took ~400-450ms on its own. 2000ms gives
    // ample margin over that baseline plus real network jitter, while the
    // 1200ms threshold below stays comfortably below it — a regression to
    // an *awaited* self-heal would land close to 2000ms+, not near 450ms.
    const REFRESH_DELAY_MS = 2000;
    let refreshCalls = 0;
    const source = createPipedreamAccountSource(
      pipedreamConfig,
      async () => "fake-token",
      async (db, clock, _config, slug, _log) => {
        refreshCalls++;
        // Simulates a real, non-instant Pipedream round trip — long enough
        // that a test asserting `resolveSessionTools` returned in well
        // under this time is a real proof of "did not wait," not a
        // coincidence of both being fast.
        await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));
        await replaceToolCache(db, clock, slug, [
          {
            toolName: "send_message",
            description: "test tool",
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
          },
        ]);
        return { appSlug: slug, toolCount: 1 };
      },
      () => new Date(),
      "development",
      testLog,
    );

    const startedAt = Date.now();
    const firstResult = await source.resolveSessionTools(handle.db, organizationId, asker, dmTurn);
    const elapsedMs = Date.now() - startedAt;

    // The connection exists but its cache was empty, so this turn mounts
    // nothing for it — the fire-and-forget heal isn't awaited, so there's
    // nothing to mount yet.
    expect(Object.keys(firstResult.mcpServers)).toHaveLength(0);
    // The real assertion: this returned fast, not after REFRESH_DELAY_MS —
    // see REFRESH_DELAY_MS's own comment for where 1200 comes from.
    expect(elapsedMs).toBeLessThan(1200);
    expect(refreshCalls).toBe(1);

    // Poll for the background refresh to land — same "poll, don't sleep a
    // fixed guess" reasoning `handle-message.live.test.ts`'s own
    // `flushUntil` documents.
    const deadline = Date.now() + REFRESH_DELAY_MS + 5000;
    let cachedRows: unknown[] = [];
    while (Date.now() < deadline) {
      cachedRows = await handle.db
        .select()
        .from(pipedreamToolCache)
        .where(eq(pipedreamToolCache.appSlug, appSlug));
      if (cachedRows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(cachedRows).toHaveLength(1);

    // A second call, after the heal has landed, sees it — proving the heal
    // wasn't just fired but actually took effect for a later turn.
    const secondResult = await source.resolveSessionTools(handle.db, organizationId, asker, dmTurn);
    expect(Object.keys(secondResult.mcpServers)).toHaveLength(1);
    expect(secondResult.permittedTools.length).toBeGreaterThan(0);
  });
});
