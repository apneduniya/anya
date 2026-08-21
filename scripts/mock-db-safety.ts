/**
 * Its own file, deliberately, rather than living inline in
 * `mock-whatsapp.ts` (where it was first written): that file's own `main()`
 * runs unconditionally at import time (`main().catch(...)` at the bottom,
 * with no `require.main`-style guard), so importing it from a unit test
 * would try to spawn real `claude` subprocesses and open a readline
 * interface against test-runner stdin. A pure, side-effect-free check has no
 * business sharing a module with that.
 *
 * See `scripts/sync-mock-db.ts`'s header for the real incident (2026-08-20/
 * 21) this exists to prevent a repeat of.
 */
import type { Config } from "../src/config/index.js";

/**
 * The one check `pnpm mock:whatsapp`'s own safety depends on. Refuses
 * outright rather than falling back to `databaseUrl`: a silent fallback here
 * is exactly how the incident happened in the first place (there was no
 * separate variable at all, so every write had nowhere else to go). Checked
 * by string equality, which catches the most likely real mistake
 * (copy-pasting the same value into both env vars) — it cannot catch two
 * different connection strings that happen to point at the same physical
 * database, but that is a materially harder and rarer misconfiguration than
 * the one this incident actually was.
 */
export function assertMockDatabaseIsSeparate(config: Config): string {
  if (!config.mockDatabaseUrl) {
    throw new Error(
      "MOCK_DATABASE_URL is not set. pnpm mock:whatsapp refuses to fall back to " +
        "DATABASE_URL — that fallback is the exact bug that put fabricated test " +
        "messages into the real chapter group's real chat history. " +
        "Run `docker compose --profile mock-db up -d` for a free local database, " +
        "point MOCK_DATABASE_URL at it (see .env.example), then `pnpm sync:mock-db`.",
    );
  }
  if (config.mockDatabaseUrl === config.databaseUrl) {
    throw new Error(
      "MOCK_DATABASE_URL is identical to DATABASE_URL. These must be two different " +
        "databases — see .env.example and scripts/sync-mock-db.ts's header.",
    );
  }
  return config.mockDatabaseUrl;
}
