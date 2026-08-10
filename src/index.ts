/**
 * Composition root.
 *
 * The **only** place a vendor adapter is selected (AGENTS.md rule 11). Nothing
 * else in the tree branches on which vendor is active; adding one is a new
 * directory plus one line here.
 */
import { loadConfig } from "./config/index.js";
import { connect } from "./db/index.js";
import { createLogger, isValidTimezone, ConfigError } from "./lib/index.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === "development",
  });

  if (!isValidTimezone(config.chapterTimezone)) {
    throw new ConfigError("CHAPTER_TIMEZONE is not a valid IANA zone", {
      chapterTimezone: config.chapterTimezone,
    });
  }

  const { db: _db, acquireLeadership, close } = connect(config.databaseUrl);

  if (!(await acquireLeadership())) {
    log.error("another instance holds leadership; exiting");
    await close();
    process.exitCode = 1;
    return;
  }

  log.info(
    {
      nodeEnv: config.nodeEnv,
      chapterTimezone: config.chapterTimezone,
      dryRun: config.safety.dryRun,
      shadowMode: config.safety.shadowMode,
    },
    "anya: leadership acquired",
  );

  if (config.safety.dryRun)
    log.warn("ANYA_DRY_RUN is on — nothing will be sent");
  if (config.safety.shadowMode)
    log.warn("ANYA_SHADOW_MODE is on — proactive output goes to DM");

  // TODO(build order, docs/architecture.md §9):
  //   transport/ → trigger gate + identity/ → agent/ + Notion MCP
  //   → social/publish/ (X first) → social/listen/ + insights/ → scheduler/ + rules/

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, "shutting down");
    await close();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  // Config and boot failures must be loud and fatal.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fatal: ${message}\n`);
  process.exitCode = 1;
});
