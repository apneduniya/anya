/**
 * Proves leader election against a real Postgres — the part a fake database
 * cannot honestly exercise, because the whole property under test is *which
 * backend session* holds a session-scoped advisory lock.
 *
 * Written after a real outage (2026-08-21): `DATABASE_URL` pointed at Neon's
 * `-pooler` endpoint, the lock landed on a shared pooled backend, the 60s
 * re-assert asked a different backend and was told the lock was taken, and
 * Anya shut herself down reporting "another instance holds leadership" when no
 * second instance existed. The pooler then never released the leaked lock, so
 * every restart was refused too. See `src/db/index.ts`'s module comment.
 *
 * **Skips itself when the lock is already held at import time.** That is not
 * timidity about flakiness: `DATABASE_URL` in a developer `.env` is usually the
 * *production* database, and a test that took this lock out from under a
 * running Anya would take her offline. Point `DATABASE_URL` at a scratch
 * database (the local mock Postgres in `docker-compose.yml` works) to actually
 * run these.
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, sql, type DbHandle } from "./index.js";

const config = loadConfig();

// Top-level, because `describe.skipIf` is evaluated at collection time — an
// in-test skip would still have opened the connections that do the damage.
const probe = connect(config.databaseUrl);
const lockIsFree = (await probe.describeLockHolder()) === null;
await probe.close();

/**
 * Stands in for `src/index.ts`'s "retry on the next tick": a query racing a
 * postgres.js reconnect rejects (`terminating connection due to administrator
 * command`, and again while the socket is still coming back), and the real
 * re-assert simply tries again 60s later. This does the same, faster.
 */
async function retrying<T>(query: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await query();
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

describe.skipIf(!lockIsFree)("leader election", () => {
  let leader: DbHandle;
  let challenger: DbHandle;

  beforeAll(() => {
    leader = connect(config.databaseUrl);
    challenger = connect(config.databaseUrl);
  });

  afterAll(async () => {
    // `leader` is deliberately closed by the last test; closing it again here
    // is the cost of not leaking it when an earlier test fails first.
    await leader.close().catch(() => {});
    await challenger.close().catch(() => {});
  });

  it("holds nothing before it asks", async () => {
    expect(await leader.holdsLeadership()).toBe(false);
    expect(await leader.describeLockHolder()).toBeNull();
  });

  it("reports the lock as held by the connection that took it, and only that one", async () => {
    expect(await leader.acquireLeadership()).toBe(true);

    expect(await leader.holdsLeadership()).toBe(true);
    expect(await challenger.holdsLeadership()).toBe(false);
    expect(await challenger.acquireLeadership()).toBe(false);
  });

  it("names the holder, so a refusal is diagnosable rather than just 'someone else'", async () => {
    const holder = await challenger.describeLockHolder();

    expect(holder).not.toBeNull();
    expect(holder?.pid).toBeTypeOf("number");
    // ISO 8601, so a log line is unambiguous about the timezone.
    expect(holder?.backendStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it("distinguishes 'I still hold it' from 'I just took it again'", async () => {
    // The bug this whole file exists for. `pg_try_advisory_lock` is re-entrant,
    // so the old re-assert could not tell a healthy tick from a reconnect that
    // silently re-took the lock on a fresh backend — it answered `true` either
    // way. `holdsLeadership` answers the question that was actually being
    // asked; the re-entrancy below is real and is exactly why it had to.
    expect(await leader.acquireLeadership()).toBe(true);
    expect(await leader.holdsLeadership()).toBe(true);

    // Still exactly one holder despite the stacked lock count.
    expect(await challenger.holdsLeadership()).toBe(false);
  });

  it("recovers when its own backend is killed underneath it", async () => {
    // The production path the re-assert was rewritten for: Neon drops an idle
    // connection (or restarts the compute), postgres.js reconnects onto a fresh
    // backend, and the lock went with the old one. Killing the backend from the
    // other connection reproduces that exactly, rather than reasoning about it.
    const before = await challenger.describeLockHolder();
    expect(before).not.toBeNull();

    await challenger.db.execute(sql`SELECT pg_terminate_backend(${before?.pid})`);

    // The first query after the kill may reject on the dead socket; postgres.js
    // reconnects on the next one. That rejection is what `src/index.ts`'s
    // `.catch` treats as "retry on the next tick", so tolerating it here is the
    // behaviour under test, not a flake being papered over.
    expect(await retrying(() => leader.holdsLeadership())).toBe(false);

    // ...and the instance recovers in place rather than needing a restart,
    // because nothing else claimed the lock while the connection was gone.
    expect(await retrying(() => leader.acquireLeadership())).toBe(true);
    expect(await leader.holdsLeadership()).toBe(true);
  });

  it("releases the lock when the connection closes", async () => {
    // The property a transaction pooler breaks: it keeps the pooled backend
    // (and the lock on it) alive after the client disconnects, so the lock
    // leaks and nothing can ever acquire it again.
    await leader.close();

    expect(await challenger.describeLockHolder()).toBeNull();
    expect(await challenger.acquireLeadership()).toBe(true);
  });
});
