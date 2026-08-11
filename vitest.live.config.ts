import { defineConfig } from "vitest/config";

/**
 * `pnpm test:live` — the contract suite run against real vendors/infrastructure
 * (a paired zaileys session, a reachable Postgres), needing real credentials.
 * Never runs in the default `pnpm test`. See agents/workflows/testing.md.
 *
 * `fileParallelism: false` is load-bearing, not a performance tweak: multiple
 * live-test files share one real Postgres and, in places, the exact same
 * hardcoded fixture JID (verified — `directory/reconcile.live.test.ts`'s
 * `syncedJid` and `identity/capabilities.live.test.ts`'s `web3LeadJid` are
 * both `919876500011@...`). Vitest's default parallel-file execution ran two
 * files' `beforeAll` inserts concurrently against the same row and produced
 * a real, reproducible unique-constraint collision — sequential execution is
 * what each file's own `beforeAll`/`afterAll` isolation already assumed.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.live.test.ts"],
    fileParallelism: false,
  },
});
