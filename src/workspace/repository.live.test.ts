/**
 * `getOrCreateWorkspaceId` against real Postgres — the idempotency and
 * race-safety claims specifically, which a fake DB can't exercise honestly.
 *
 * Needs `DATABASE_URL`. Run via `pnpm test:live`, never in `pnpm test`.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { workspaces } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import { getOrCreateWorkspaceId } from "./repository.js";

const config = loadConfig();
let handle: DbHandle;

const owner = toJid("919876500601@s.whatsapp.net");

afterAll(async () => {
  await handle.db
    .delete(workspaces)
    .where(eq(workspaces.scope, `private:${owner}`));
  await handle.db.delete(workspaces).where(eq(workspaces.scope, "internal"));
  await handle.close();
});

beforeAll(() => {
  handle = connect(config.databaseUrl);
});

describe("getOrCreateWorkspaceId", () => {
  it("creates a row on first use and returns the same id on a second call", async () => {
    const first = await getOrCreateWorkspaceId(handle.db, {
      kind: "private",
      ownerJid: owner,
    });
    const second = await getOrCreateWorkspaceId(handle.db, {
      kind: "private",
      ownerJid: owner,
    });
    expect(second).toBe(first);

    const rows = await handle.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.scope, `private:${owner}`));
    expect(rows).toHaveLength(1);
  });

  it("gives two different scopes two different ids", async () => {
    const privateId = await getOrCreateWorkspaceId(handle.db, {
      kind: "private",
      ownerJid: owner,
    });
    const internalId = await getOrCreateWorkspaceId(handle.db, {
      kind: "internal",
    });
    expect(privateId).not.toBe(internalId);
  });

  it("survives a concurrent first-touch of the same scope without erroring", async () => {
    const freshOwner = toJid("919876500602@s.whatsapp.net");
    try {
      const [a, b] = await Promise.all([
        getOrCreateWorkspaceId(handle.db, {
          kind: "private",
          ownerJid: freshOwner,
        }),
        getOrCreateWorkspaceId(handle.db, {
          kind: "private",
          ownerJid: freshOwner,
        }),
      ]);
      expect(a).toBe(b);

      const rows = await handle.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.scope, `private:${freshOwner}`));
      expect(rows).toHaveLength(1);
    } finally {
      await handle.db
        .delete(workspaces)
        .where(eq(workspaces.scope, `private:${freshOwner}`));
    }
  });
});
