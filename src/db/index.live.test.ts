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
 * **Opt-in: set `ANYA_LEADER_ELECTION_TEST=1` to run it.** These tests take,
 * kill and release the real leadership lock, so against a production
 * `DATABASE_URL` they would take Anya offline. An earlier version gated on
 * "is the lock free right now?" instead, which review correctly rejected as no
 * guarantee at all: production's lock is genuinely free for a moment whenever
 * its connection is replaced, so the unsafe window is small but real and the
 * header promised safety it could not deliver. An explicit flag can be wrong
 * only if someone sets it wrongly. The lock-is-free check is kept underneath it
 * as a second gate, not as the guarantee.
 *
 * Point `DATABASE_URL` at a scratch database — the local mock Postgres in
 * `docker-compose.yml` works:
 *   `DATABASE_URL=$MOCK_DATABASE_URL ANYA_LEADER_ELECTION_TEST=1 pnpm test:live src/db/`
 *
 * Run manually via `pnpm test:live`, never in `pnpm test`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { connect, LEADER_LOCK_KEY, sql, type DbHandle } from "./index.js";

const config = loadConfig();

// Top-level, because `describe.skipIf` is evaluated at collection time — an
// in-test skip would still have opened the connections that do the damage.
const optedIn = process.env.ANYA_LEADER_ELECTION_TEST === "1";
// `finally`, because without it any rejection here (a stopped Postgres, "too
// many connections", a role that cannot see pg_stat_activity) escapes at
// module load with the client still open — `max: 1`, no idle timeout, nothing
// left owning it — and `pnpm test:live` carries on holding that socket.
const lockIsFree = optedIn ? await probeLockIsFree() : false;

async function probeLockIsFree(): Promise<boolean> {
  const probe = connect(config.databaseUrl);
  try {
    return (await probe.describeLockHolder()) === null;
  } finally {
    await probe.close();
  }
}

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

describe.skipIf(!optedIn || !lockIsFree)("leader election", () => {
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

  it("ignores an unrelated advisory lock — it looks for one key, not any lock", async () => {
    // Deterministic on purpose. Holding the decoy *alongside* the real lock
    // proves nothing: `LIMIT 1` is unordered, so dropping the key predicate
    // still returned the right row by luck (measured — that mutation passed).
    // With the decoy as the only advisory lock in the database, a query that
    // stopped filtering on the key has exactly one wrong answer to give.
    await challenger.db.execute(sql`SELECT pg_advisory_lock(${LEADER_LOCK_KEY + 1})`);
    try {
      expect(await challenger.describeLockHolder()).toBeNull();
      expect(await challenger.holdsLeadership()).toBe(false);
    } finally {
      await challenger.db.execute(sql`SELECT pg_advisory_unlock(${LEADER_LOCK_KEY + 1})`);
    }

    // Not covered, and worth saying rather than implying otherwise: the sibling
    // defect is the same key held in a *different database* on the same cluster
    // (`pg_locks` is cluster-wide; advisory locks are not). The `l.database`
    // filter closes it. Pinning it would mean creating and dropping a second
    // database mid-suite — more cost than a one-line predicate is worth.
  });

  it("reports the lock as held by the connection that took it, and only that one", async () => {
    expect(await leader.acquireLeadership()).toBe(true);

    expect(await leader.holdsLeadership()).toBe(true);
    expect(await challenger.holdsLeadership()).toBe(false);
    expect(await challenger.acquireLeadership()).toBe(false);
  });

  it("names the right holder — the leader's own backend, not just any lock", async () => {
    // Asserting only "a pid, and a timestamp that looks ISO" passed even with
    // the lock-key predicate deleted from the query, which is how the missing
    // `database` filter got through the first time. Compare against the
    // leader's actual backend pid: nothing weaker distinguishes "found our
    // lock" from "found a lock".
    const rows = (await leader.db.execute(sql`SELECT pg_backend_pid()`)) as unknown as {
      pg_backend_pid: number;
    }[];
    const leaderPid = rows[0]?.pg_backend_pid;
    expect(leaderPid).toBeTypeOf("number");

    const holder = await challenger.describeLockHolder();

    expect(holder?.pid).toBe(leaderPid);
    // ISO 8601, so a log line is unambiguous about the timezone.
    expect(holder?.backendStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // The liveness field `scripts/health-check.ts` reads. It must be a real,
    // recent timestamp — we queried on this connection moments ago — because a
    // health check that silently receives `null` degrades to "holder exists",
    // which is exactly the check that stayed green through the outage.
    expect(holder?.lastActivityAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    // Postgres computes this, so it is free of the clock skew between this
    // process and the database — the real VM's first run read `-3` seconds
    // when the caller diffed it locally.
    expect(holder?.idleSeconds).toBeLessThan(60);
    expect(holder?.idleSeconds).toBeGreaterThanOrEqual(0);
  });

  it("is re-entrant on acquire, and that does not create a second holder", async () => {
    // Re-taking a lock this connection already holds succeeds and stacks
    // another count. That is the property that made the old re-assert useless,
    // and it is still true — pinned here so nobody "simplifies" the new check
    // back into an acquire call. Note this alone proves nothing about
    // `holdsLeadership`: the discrimination only becomes observable once the
    // backend actually changes, which is the kill test below.
    expect(await leader.acquireLeadership()).toBe(true);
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
    // THE defect, stated as an assertion: the backend is new and holds nothing.
    expect(await retrying(() => leader.holdsLeadership())).toBe(false);

    // ...while `acquireLeadership()` — what the old re-assert called every 60s
    // — answers `true` here. Same moment, same connection, opposite answers:
    // the old code read that `true` as "still healthy" and carried on with a
    // lock it had silently just re-taken on a different backend. This pair is
    // the whole reason `holdsLeadership` exists.
    expect(await retrying(() => leader.acquireLeadership())).toBe(true);

    // And recovery is in place — no restart needed, because nothing else
    // claimed the lock while the connection was gone.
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
