/**
 * Database connection and leader election.
 *
 * The advisory lock is not optional hardening: ADR 0004 runs Anya on a borrowed VM
 * that will be migrated, and a migration is exactly when two instances briefly run
 * at once. Two tickers means two sends (reconciliation.md case 9).
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import * as schema from "./schema.js";
import { LEADER_LOCK_KEY } from "./schema.js";

export type Db = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  readonly db: Db;
  /** Session-scoped advisory lock. Released when this connection closes. */
  acquireLeadership(): Promise<boolean>;
  close(): Promise<void>;
}

export function connect(databaseUrl: string): DbHandle {
  // max: 1 keeps the advisory lock on a single, stable session — a pooled
  // connection could hand a later query to a different backend that does not
  // hold the lock.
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
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}

export { schema, sql };
export * from "./schema.js";
