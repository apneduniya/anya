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
  loadAttachmentOrphanCandidates,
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
      // Reported, not returned on. Orphans are exactly the objects with no
      // `attachments` row, so whether any *row* is old enough to evict says
      // nothing about whether an orphan is waiting — and returning here meant the
      // sweep never ran on a deployment that had nothing else to evict, which is
      // the common case. Caught by running the script for real.
      process.stdout.write(
        `Nothing to evict — no stored attachment is older than ${config.attachments.retentionDays} days.\n`,
      );
    }

    if (candidates.length > 0) {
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
    }

    // Counted before the dry-run gate, or `--dry-run` would under-report what
    // `--apply` is about to touch — which is the one thing a dry run must not do.
    const orphanIds = await loadAttachmentOrphanCandidates(db, olderThan);
    if (orphanIds.length > 0) {
      process.stdout.write(
        `\n${orphanIds.length} orphan candidate(s) — messages that could carry an attachment but have no row. Their keys would be deleted (idempotent if absent).\n`,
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
    // The orphan sweep, second so a failure here cannot stop the eviction that
    // actually frees tracked storage.
    //
    // These are objects R2 accepted while the follow-up insert failed, so no
    // `attachments` row exists and the loop above can never see them. Nothing in
    // the codebase can enumerate them either — `AttachmentStore` has no `list()`,
    // on purpose. They are reachable only because the key is derived from the
    // message id, which is still in `messages`.
    //
    // Deletes by key without checking existence first: R2's delete is idempotent
    // server-side for a missing key (see `attachments/r2.ts`), and most candidates
    // never had an object — capture skipped, R2 unconfigured, or the download
    // failed — so a HEAD per candidate would double the request count to learn
    // nothing the delete does not already handle.
    let orphansSwept = 0;
    if (orphanIds.length > 0) {
      for (const messageId of orphanIds) {
        try {
          await store.delete(`attachments/${messageId}`);
          orphansSwept += 1;
        } catch (cause) {
          log.error(
            { err: cause, messageId },
            "evict-attachments: failed to sweep one orphan candidate — continuing",
          );
        }
      }
    }

    process.stdout.write(`\nEvicted ${evicted} attachment(s).`);
    if (orphansSwept > 0) {
      process.stdout.write(` Swept ${orphansSwept} orphan candidate key(s).`);
    }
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
