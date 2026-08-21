/**
 * Database connection and leader election.
 *
 * The advisory lock is not optional hardening: ADR 0004 runs Anya on a borrowed VM
 * that will be migrated, and a migration is exactly when two instances briefly run
 * at once. Two tickers means two sends (reconciliation.md case 9).
 *
 * **Leader election requires a session-stable connection — never a pooler.**
 * `pg_try_advisory_lock` takes a *session*-scoped lock, so it is only meaningful
 * when every query in this process reaches the same backend and that backend dies
 * with the process. Behind a transaction pooler (Neon's `-pooler` endpoint,
 * PgBouncer, pgcat) neither holds: the lock lands on whichever pooled server
 * connection served that one statement, a later statement asks a *different* one,
 * and — verified against a real Neon pooler, 2026-08-21 — the pooler does **not**
 * release the lock when the client disconnects, so it leaks and no instance can
 * ever acquire it again. That took Anya down for two hours.
 *
 * Reproduced locally against a real PgBouncer 1.25 in transaction mode over the
 * mock Postgres, which is what settles *which* half is the fatal one. Both a
 * direct and a pooled connection reported `acquireLeadership() === true` and
 * `holdsLeadership() === true` — with one client and a warm pool every statement
 * happened to land on the same backend — but after `close()` the direct one
 * released the lock (`describeLockHolder()` null) and the pooled one **did not**,
 * still naming the same leaked backend.
 *
 * So `holdsLeadership` is a real check with a real limit: it catches a pooler
 * that actually re-routes, and cannot catch one that happens not to. Since the
 * detector cannot be made reliable cheaply, `looksLikeConnectionPooler` below
 * refuses the known-pooler URL shapes outright and `src/index.ts` fails the boot
 * on it. Both are best-effort; the durable fix is the `.env` being right.
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import * as schema from "./schema.js";
import { LEADER_LOCK_KEY } from "./schema.js";

export type Db = PostgresJsDatabase<typeof schema>;

/** Whoever currently holds `LEADER_LOCK_KEY`, for a diagnosable log line. */
export interface LockHolder {
  readonly pid: number;
  readonly clientAddr: string | null;
  readonly state: string | null;
  /** ISO 8601, not a `Date`: see `describeLockHolder`. */
  readonly backendStartedAt: string | null;
}

export interface DbHandle {
  readonly db: Db;
  /**
   * Take the session-scoped advisory lock. Re-entrant: calling this while
   * already holding it succeeds again and stacks another lock count, so it is
   * **not** a liveness check — use `holdsLeadership` for that.
   */
  acquireLeadership(): Promise<boolean>;
  /**
   * Does *this* connection's backend hold the lock right now? Distinct from
   * `acquireLeadership` in the case that matters: after postgres.js
   * transparently reconnects, a re-`acquire` silently succeeds on the fresh
   * backend and reports health while the lock this process actually took is
   * gone. This asks Postgres who holds it instead of asking for it again.
   */
  holdsLeadership(): Promise<boolean>;
  /** Null when nobody holds it. For logging only — never an access decision. */
  describeLockHolder(): Promise<LockHolder | null>;
  close(): Promise<void>;
}

/**
 * Names why `databaseUrl` looks like a connection pooler, or null if it does
 * not. Only the leader-election boot path should care — an ordinary script
 * holds no session state and is perfectly happy pooled, which is why this is a
 * caller's check rather than something `connect` enforces.
 *
 * Deliberately a shape-match against the two poolers this deployment can
 * actually meet, not a general claim: there is no protocol-level way to ask
 * "am I behind a pooler", and the runtime check (`holdsLeadership`) provably
 * misses some pooled setups — see the module comment. A false negative here is
 * the expected failure mode, so treat this as one layer, not the answer.
 */
export function looksLikeConnectionPooler(databaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // Not this function's job to validate the URL — config already did.
    return null;
  }

  // Neon's pooled endpoint is the same host with `-pooler` appended to the
  // endpoint id: `ep-xxx-pooler.<region>.aws.neon.tech`.
  if (/-pooler\./.test(url.hostname)) {
    return `the host ${url.hostname} is Neon's pooled endpoint (the direct one drops "-pooler")`;
  }

  // PgBouncer's conventional port. A pooler on some other port slips through,
  // which is the disclosed limit above.
  if (url.port === "6432") {
    return `port 6432 is PgBouncer's conventional port`;
  }

  return null;
}

export function connect(databaseUrl: string): DbHandle {
  // max: 1 keeps the advisory lock on a single, stable session — a pooled
  // connection could hand a later query to a different backend that does not
  // hold the lock. This bounds *this client's* concurrency only; it cannot
  // undo a pooler sitting between here and Postgres. See the module comment.
  const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema });

  return {
    db,
    async acquireLeadership(): Promise<boolean> {
      const rows = await client<{ locked: boolean }[]>`
        SELECT pg_try_advisory_lock(${LEADER_LOCK_KEY}) AS locked
      `;
      return rows[0]?.locked === true;
    },
    async holdsLeadership(): Promise<boolean> {
      // `pg_locks` splits a bigint advisory key across two oid columns —
      // `classid` is the high 32 bits, `objid` the low 32 — with
      // `objsubid = 1` marking the single-argument `pg_advisory_lock(bigint)`
      // form this codebase uses (the two-argument form is 2). `mode` is pinned
      // to exclusive because `pg_advisory_lock_shared` takes the *same* key in
      // a mode several sessions can hold at once — nothing here does that
      // today, and this makes sure it could never be read as leadership.
      const rows = await client<{ held: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND objsubid = 1
            AND ((classid::bigint << 32) | objid::bigint) = ${LEADER_LOCK_KEY}
            AND mode = 'ExclusiveLock'
            AND granted
            AND pid = pg_backend_pid()
        ) AS held
      `;
      return rows[0]?.held === true;
    },
    async describeLockHolder(): Promise<LockHolder | null> {
      // `host(...)` rather than the raw inet so a log line is a plain string.
      // A pooler shows up here as 127.0.0.1 (it connects to Postgres locally),
      // which is itself the tell that a pooler is in the path.
      // `to_json(...)#>>'{}'` renders the timestamptz as ISO 8601 rather than
      // leaving the format to chance. Measured, not assumed: postgres.js hands
      // this column back as the raw `2026-08-21 07:03:33.836526+00` *string*,
      // not a Date, and JS only parses that shape by leniency.
      const rows = await client<
        {
          pid: number;
          client_addr: string | null;
          state: string | null;
          backend_started_at: string | null;
        }[]
      >`
        SELECT
          a.pid,
          host(a.client_addr) AS client_addr,
          a.state,
          to_json(a.backend_start) #>> '{}' AS backend_started_at
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory'
          AND l.objsubid = 1
          AND ((l.classid::bigint << 32) | l.objid::bigint) = ${LEADER_LOCK_KEY}
          AND l.mode = 'ExclusiveLock'
          AND l.granted
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return null;
      return {
        pid: row.pid,
        clientAddr: row.client_addr,
        state: row.state,
        backendStartedAt: row.backend_started_at,
      };
    },
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}

export { schema, sql };
export * from "./schema.js";
