import { defineConfig } from "vitest/config";

/**
 * Load `.env` the same way every other entry point does.
 *
 * `package.json` runs `dev`, `start`, `seed:org`, and `mock:whatsapp` with
 * `--env-file=.env`, but `test:live` had no equivalent —
 * and `--env-file` is a Node flag, not something that can be passed through
 * the `vitest` binary. So `pnpm test:live` failed every file at import time
 * with "DATABASE_URL is required", i.e. the suite documented as the way to
 * verify DB behaviour could not be run at all without hand-exporting the
 * environment first. Doing it here keeps the fix in the file that owns this
 * suite's setup, rather than in a brittle `node ./node_modules/...` path.
 *
 * Tolerant of a missing `.env`: CI may supply the environment directly, and
 * an absent file is not an error — `loadConfig` will produce a far better
 * message than a filesystem stack trace if something is genuinely unset.
 */
try {
  process.loadEnvFile(".env");
} catch {
  // No .env — rely on whatever is already in the environment.
}

/**
 * `pnpm test:live` — the contract suite run against real vendors/infrastructure
 * (a paired zaileys session, a reachable Postgres), needing real credentials.
 * Never runs in the default `pnpm test`. See agents/workflows/testing.md.
 *
 * `fileParallelism: false` is load-bearing, not a performance tweak: multiple
 * live-test files share one real Postgres, and at least one hardcoded fixture
 * JID has been observed reused across files (`identity/capabilities.live.test.ts`'s
 * `web3LeadJid`, `919876500011@...` — its original collision partner,
 * `directory/reconcile.live.test.ts`, no longer exists post-plan-0003, but the
 * risk this flag guards against is general, not tied to that one pair).
 * Vitest's default parallel-file execution ran two files' `beforeAll` inserts
 * concurrently against the same row and produced a real, reproducible
 * unique-constraint collision — sequential execution is what each file's own
 * `beforeAll`/`afterAll` isolation already assumed.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.live.test.ts"],
    fileParallelism: false,
    /**
     * Vitest's 5s default is a sensible bound for a unit test and a
     * meaningless one here: these files talk to a real, possibly remote
     * Postgres, and several seed a dozen or more rows through
     * `recordInboundMessage` — one round-trip transaction each. Measured
     * against a hosted database, `history.live.test.ts` alone takes ~15s and
     * was failing on the clock rather than on any assertion, which reads as a
     * broken test when nothing is broken.
     */
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
