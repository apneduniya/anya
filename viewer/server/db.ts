/**
 * Connects to whichever of Anya's two databases the caller asked for — real
 * production or the mock one (`scripts/sync-mock-db.ts`) — never anything
 * else, and never both at once for a single request.
 *
 * Deliberately its own tiny config reader rather than importing
 * `src/config/index.ts`: that schema requires the whole app's env (WhatsApp
 * auth, Pipedream, model keys) to validate at all, none of which this
 * read-only viewer needs. Reusing `src/db/schema.ts` directly (a plain
 * relative import, no package boundary — this viewer is a sibling
 * deployable per ADR 0020, not a published consumer of Anya's code) avoids
 * hand-duplicating ~700 lines of table definitions that would silently drift
 * out of sync with the real schema otherwise.
 */
import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "../../src/db/schema.js";

export type ViewerDb = PostgresJsDatabase<typeof schema>;
export type Source = "real" | "mock";

export interface SourceInfo {
  readonly id: Source;
  readonly label: string;
  readonly configured: boolean;
}

function sourceUrl(source: Source): string | undefined {
  return source === "real" ? process.env.DATABASE_URL : process.env.MOCK_DATABASE_URL;
}

export function describeSources(): readonly SourceInfo[] {
  return [
    {
      id: "real",
      label: "Live production",
      configured: Boolean(process.env.DATABASE_URL),
    },
    {
      id: "mock",
      label: "Mock (pnpm sync:mock-db)",
      configured: Boolean(process.env.MOCK_DATABASE_URL),
    },
  ];
}

// One lazily-created connection per source for this process's lifetime —
// this is a short-lived local dev tool, not a long-running service that
// needs connection churn management.
const connections = new Map<Source, ViewerDb>();

export function getDb(source: Source): ViewerDb {
  const existing = connections.get(source);
  if (existing) return existing;

  const url = sourceUrl(source);
  if (!url) {
    throw new HttpError(
      400,
      `The "${source}" source has no connection string configured (${
        source === "real" ? "DATABASE_URL" : "MOCK_DATABASE_URL"
      } is unset in viewer/.env).`,
    );
  }
  // `max: 3` — a handful of concurrent requests from one browser tab, never
  // production traffic; no advisory-lock/leadership concerns here at all,
  // this viewer never writes.
  const client = postgres(url, { max: 3, onnotice: () => {} });
  const db = drizzle(client, { schema });
  connections.set(source, db);
  return db;
}

/** A typed error `routes.ts` catches once, at the edge, instead of every
 * handler individually deciding its own status code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export { schema };
