#!/usr/bin/env node
/**
 * Plan 0005 open question 7, closed: a workspace's files live only on the
 * disposable host VM (ADR 0004), unlike everything else here — Postgres is
 * external (Neon), R2-stored media is external, but a scope's filesystem
 * workspace is local disk with nothing durable behind it until this runs.
 *
 * One gzipped JSON snapshot per scope (`workspace/backup.ts`), uploaded to
 * the same R2 bucket `attachments/` already uses under a distinct
 * `workspace-backups/` key prefix — reusing the existing bucket and
 * credentials rather than standing up a second one, since nothing about
 * this needs a separate trust boundary from chat-archive media. Each run
 * **overwrites** the previous snapshot for that scope (one rolling "latest"
 * per workspace, not a version history): the actual risk this defends
 * against is VM loss/migration, not point-in-time corruption recovery, so a
 * single current copy is the proportionate answer, not a growing archive
 * nobody asked for. Skips a scope entirely if its workspace directory was
 * never actually written to (`getOrCreateWorkspaceId` creates a DB row
 * without creating a directory; only a first file write does).
 *
 * Standalone operational script, not part of the live process — same
 * posture as `scripts/evict-attachments.ts` (AGENTS.md's own description of
 * `scripts/`), meant to be invoked by system cron or run by hand on a
 * schedule an operator chooses, not a new `src/scheduler/` job.
 *
 * Usage: `pnpm backup:workspaces`
 */
import fs from "node:fs/promises";
import { buildWorkspaceSnapshot } from "../src/workspace/backup.js";
import { listAllWorkspaces } from "../src/workspace/repository.js";
import { workspaceRoot } from "../src/workspace/paths.js";
import { parseScope } from "../src/scope/types.js";
import {
  createR2AttachmentStore,
  isR2Configured,
} from "../src/attachments/r2.js";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { ConfigError, VendorError, createLogger } from "../src/lib/index.js";

/** Never collides with `attachments/<messageId>` — a plain uuid, unprefixed. */
function backupKey(workspaceId: string): string {
  return `workspace-backups/${workspaceId}.snapshot.gz`;
}

async function main(): Promise<void> {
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
      "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_ENDPOINT must all be set to back up workspaces",
    );
  }
  const store = createR2AttachmentStore(r2Config);

  const { db, close } = connect(config.databaseUrl);
  try {
    const rows = await listAllWorkspaces(db);
    if (rows.length === 0) {
      process.stdout.write("No workspaces exist yet — nothing to back up.\n");
      return;
    }

    let backedUp = 0;
    let skippedEmpty = 0;
    let failed = 0;
    for (const row of rows) {
      const scope = parseScope(row.scope);
      if (scope === null) {
        // Should be unreachable — `row.scope` came from this same table's
        // own writer (`getOrCreateWorkspaceId`'s `serializeScope`) — but a
        // row this function can't parse is skipped, never a reason to abort
        // every other scope's backup.
        log.error(
          { workspaceId: row.id, rawScope: row.scope },
          "backup-workspaces: unparseable scope column — skipping this row",
        );
        failed += 1;
        continue;
      }

      const root = workspaceRoot(config.workspace.rootDir, scope);
      const exists = await fs
        .stat(root)
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        skippedEmpty += 1;
        continue;
      }

      try {
        const snapshot = await buildWorkspaceSnapshot(root);
        await store.put(backupKey(row.id), snapshot, "application/gzip");
        backedUp += 1;
      } catch (cause) {
        failed += 1;
        log.error(
          { err: cause, workspaceId: row.id, scope: row.scope },
          "backup-workspaces: failed to back up one workspace — continuing with the rest",
        );
      }
    }

    process.stdout.write(
      `Backed up ${backedUp} workspace(s) (${skippedEmpty} had no files yet, ${failed} failed).\n`,
    );
    if (failed > 0) process.exitCode = 1;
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
