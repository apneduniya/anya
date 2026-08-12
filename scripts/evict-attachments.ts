#!/usr/bin/env node
/**
 * Chat archive plan Phase 4: age-based eviction. A deliberate policy choice
 * (`ANYA_ATTACHMENT_RETENTION_DAYS`), not a response to a capacity limit —
 * R2 is cheap enough at chapter scale that nothing forces this (see the
 * chat archive plan's own R2-pricing correction). Deletes the R2 object and
 * marks the `attachments` row `evicted` — never a hard delete of the row
 * itself, so the message and its history context survive; only the "you
 * can retrieve this" promise goes away.
 *
 * Usage:
 *   pnpm evict:attachments            # dry run — prints what would be evicted, deletes nothing
 *   pnpm evict:attachments --apply    # actually deletes from R2 and marks rows evicted
 *
 * Dry-run by default, matching `pnpm sync:directory`'s established
 * pattern for exactly this class of action: a human sees what would change
 * before anything is deleted. Deliberately NOT the full `croner`-based
 * in-process scheduler the architecture docs mention as a future
 * possibility — this is a standalone operational script (AGENTS.md's own
 * description of `scripts/`: "outside src/'s module boundaries since none
 * run as part of the live process"), meant to be invoked by system cron or
 * run by hand, not a new always-on component of the main Anya process.
 *
 * Deliberately NOT the full proactive `rules/`/`scheduler/` system either —
 * that doesn't exist yet, and this doesn't need it: eviction is not a
 * decision Anya makes about what to say to anyone, it's routine
 * housekeeping with no audience.
 */
import {
  loadStoredBefore,
  markEvicted,
} from "../src/attachments/repository.js";
import {
  createR2AttachmentStore,
  isR2Configured,
} from "../src/attachments/r2.js";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import {
  ConfigError,
  VendorError,
  createLogger,
  systemClock,
} from "../src/lib/index.js";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === "development",
  });

  const r2Config = {
    accountId: config.attachments.r2AccountId,
    accessKeyId: config.attachments.r2AccessKeyId,
    secretAccessKey: config.attachments.r2SecretAccessKey,
    bucketName: config.attachments.r2BucketName,
    endpoint: config.attachments.r2Endpoint,
  };
  if (!isR2Configured(r2Config)) {
    throw new ConfigError(
      "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_ENDPOINT must all be set to run eviction",
    );
  }
  const store = createR2AttachmentStore(r2Config);

  const { db, close } = connect(config.databaseUrl);
  try {
    const now = systemClock();
    const olderThan = new Date(
      now.getTime() - config.attachments.retentionDays * 24 * 60 * 60 * 1000,
    );
    const candidates = await loadStoredBefore(db, olderThan);

    if (candidates.length === 0) {
      process.stdout.write(
        `Nothing to evict — no stored attachment is older than ${config.attachments.retentionDays} days.\n`,
      );
      return;
    }

    process.stdout.write(
      `${
        apply ? "Evicting" : "Would evict"
      } ${candidates.length} attachment(s) older than ` +
        `${config.attachments.retentionDays} days (captured before ${olderThan.toISOString()}):\n`,
    );
    for (const row of candidates) {
      process.stdout.write(
        `  ${row.id} — ${row.kind}, ${row.fileName ?? "(unnamed)"}, captured ${row.capturedAt.toISOString()}\n`,
      );
    }

    if (!apply) {
      process.stdout.write(
        "\nDry run — nothing was deleted. Re-run with --apply to evict.\n",
      );
      return;
    }

    let evicted = 0;
    let failed = 0;
    for (const row of candidates) {
      try {
        await store.delete(row.r2Key);
        await markEvicted(db, row.id, now);
        evicted += 1;
      } catch (cause) {
        failed += 1;
        log.error(
          { err: cause, attachmentId: row.id, r2Key: row.r2Key },
          "evict-attachments: failed to evict one attachment — continuing with the rest",
        );
      }
    }
    process.stdout.write(`\nEvicted ${evicted} attachment(s).`);
    if (failed > 0) {
      process.stdout.write(` ${failed} failed — see the logged errors above.`);
      process.exitCode = 1;
    }
    process.stdout.write("\n");
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof VendorError) {
    process.stderr.write(
      `fatal: ${error.vendor} (${error.failure}): ${error.message}\n`,
    );
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fatal: ${message}\n`);
  }
  process.exitCode = 1;
});
