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
  /**
   * When this session last changed state — i.e. last ran a query. ISO 8601.
   *
   * This is the liveness signal, and it is the reason `describeLockHolder`
   * reports more than a pid. A holder *existing* proves very little: during
   * the 2026-08-21 outage a leaked pooler backend held the lock for two hours
   * with no process behind it, so "somebody holds it" was true the entire time
   * Anya was down. What discriminates is that a live leader re-asserts every
   * `LEADERSHIP_REASSERT_MS`, so its `state_change` is always seconds old —
   * measured on the real deployment: 09:38:44 then 09:39:44, exactly 60s apart.
   * A stale holder is a leaked lock or a wedged process, either way not a
   * healthy leader.
   *
   * Reported for the log line only — compare with `idleSeconds`, never by
   * diffing this against a local clock. See that field.
   */
  readonly lastActivityAt: string | null;
  /**
   * How long the holder has been idle, **computed by Postgres**, not by
   * subtracting `lastActivityAt` from the caller's own `Date.now()`.
   *
   * Not a convenience. The first version of the liveness check did diff
   * against a local clock and the very first run on the real VM returned
   * `idleSeconds: -3` — the database's clock and the box's clock disagree by a
   * few seconds, which is ordinary for a managed Postgres on another machine.
   * A few seconds is harmless; the same skew at a few minutes silently inverts
   * the check, because a box whose clock lags makes a genuinely stale holder
   * look fresh — the exact failure the check exists to catch, failing open.
   * Both timestamps come from the same clock here, so no skew exists to get
   * wrong.
   */
  readonly idleSeconds: number | null;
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
 * What a `DATABASE_URL` looks like from the outside. `"unknown"` is a real
 * third answer, not an error: the URL may be a form `new URL` cannot parse
 * (libpq's `host=... port=...` keyword string) or a pooler shape nobody has
 * taught this function about, and the honest report is "could not tell" rather
 * than a confident `"direct"`.
 */
export type PoolerVerdict =
  | { readonly kind: "pooled"; readonly reason: string }
  | { readonly kind: "direct" }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * Whether `databaseUrl` looks like it points at a connection pooler. Only the
 * leader-election boot path should care — an ordinary script holds no session
 * state and is perfectly happy pooled, which is why this is a caller's check
 * rather than something `connect` enforces.
 *
 * Deliberately a shape-match against known pooler URL forms, not a general
 * claim: there is no protocol-level way to ask "am I behind a pooler", and the
 * runtime check (`holdsLeadership`) provably misses some pooled setups — see
 * the module comment. **A false negative is the expected failure mode.** A
 * PgBouncer on the default 5432, an RDS Proxy, or any pooler on a host that
 * does not advertise itself in its name all return `"direct"` here and boot.
 * Treat this as one cheap layer, never the answer; the `.env` being right is
 * still what actually prevents the outage.
 */
export function looksLikeConnectionPooler(databaseUrl: string): PoolerVerdict {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // Config validates that DATABASE_URL is *present*, not that it parses
    // (`z.string().min(1)`), and libpq keyword strings are legitimately
    // unparseable here. Neither is this function's job — but silently
    // answering "direct" would be a lie, so the caller gets to log it.
    return { kind: "unknown", reason: "DATABASE_URL is not a parseable URL" };
  }

  // `new URL` only lowercases the host for *special* schemes (http, https,
  // ws, ftp, file). `postgresql:` is not one of them, so the host case is
  // preserved verbatim while DNS resolves it case-insensitively — i.e. a
  // mixed-case pooler hostname connects perfectly and would slip straight
  // past a case-sensitive match. Found in review, before this shipped.
  const host = url.hostname.toLowerCase();

  // Neon: the pooled endpoint is the same host with `-pooler` appended to the
  // endpoint id, `ep-xxx-pooler.<region>.aws.neon.tech`.
  if (host.includes("-pooler.")) {
    return {
      kind: "pooled",
      reason: `the host ${url.hostname} is Neon's pooled endpoint (the direct one drops "-pooler")`,
    };
  }

  // Supabase: a separate host entirely, `aws-0-<region>.pooler.supabase.com`.
  if (host.includes(".pooler.")) {
    return {
      kind: "pooled",
      reason: `the host ${url.hostname} is a pooler endpoint`,
    };
  }

  // PgBouncer's conventional port, and Supabase's transaction-mode port. A
  // pooler on any other port slips through — see the disclosure above.
  if (url.port === "6432" || url.port === "6543") {
    return {
      kind: "pooled",
      reason: `port ${url.port} is a conventional connection-pooler port`,
    };
  }

  return { kind: "direct" };
}

export function connect(databaseUrl: string): DbHandle {
  // max: 1 keeps the advisory lock on a single, stable session — a pooled
  // connection could hand a later query to a different backend that does not
  // hold the lock. This bounds *this client's* concurrency only; it cannot
  // undo a pooler sitting between here and Postgres. See the module comment.
  //
  // `max_lifetime: null` is not a tuning knob, it is required for correctness
  // and was missing. postgres.js defaults it to `60 * (30 + Math.random() * 30)`
  // seconds (`postgres/src/index.js`), so it retires a perfectly healthy
  // connection every 30-60 minutes and silently opens a new backend — taking
  // the session-scoped advisory lock with it, no error, no network fault.
  // Measured against a real Postgres with the lifetime shortened: the lock
  // simply vanished from `pg_locks` at the rollover. The leader would then
  // hold no lock at all until the next 60s re-assert noticed, a window in
  // which a second instance could legitimately acquire it and two Anyas run in
  // one WhatsApp group. postgres.js's own internal LISTEN connection sets
  // exactly this for exactly this reason: a session that means something must
  // not be recycled underneath its owner.
  const client = postgres(databaseUrl, {
    max: 1,
    max_lifetime: null,
    onnotice: () => {},
  });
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
      //
      // The `database` filter is redundant here (our own backend is by
      // definition in our own database) and load-bearing in
      // `describeLockHolder`, which has no pid to scope by: advisory locks are
      // per-database but `pg_locks` is cluster-wide, so the same key held in
      // some *other* database on the same cluster shows up in this view.
      // Written the same way in both so neither reads as an oversight.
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
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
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
          last_activity_at: string | null;
          idle_seconds: number | null;
        }[]
      >`
        SELECT
          a.pid,
          host(a.client_addr) AS client_addr,
          a.state,
          to_json(a.backend_start) #>> '{}' AS backend_started_at,
          to_json(a.state_change) #>> '{}' AS last_activity_at,
          EXTRACT(EPOCH FROM (now() - a.state_change))::float8 AS idle_seconds
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory'
          AND l.objsubid = 1
          AND ((l.classid::bigint << 32) | l.objid::bigint) = ${LEADER_LOCK_KEY}
          AND l.mode = 'ExclusiveLock'
          AND l.granted
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return null;
      return {
        pid: row.pid,
        clientAddr: row.client_addr,
        state: row.state,
        backendStartedAt: row.backend_started_at,
        lastActivityAt: row.last_activity_at,
        idleSeconds: row.idle_seconds,
      };
    },
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}

export { schema, sql };
export * from "./schema.js";
