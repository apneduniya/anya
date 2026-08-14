#!/usr/bin/env node
/**
 * The other half of `scripts/backup-workspaces.ts` — downloads one scope's
 * latest snapshot from R2 and restores it into the local, configured
 * workspace root. Meant for exactly the scenario ADR 0004 already names as
 * expected (a VM lost or migrated) and the same "documented, live-tested
 * same-day redeploy" obligation plan 0005's Phase 7 exit criteria already
 * requires — this is the workspace half of that runbook.
 *
 * Restoring is additive (`workspace/backup.ts`'s own doc comment): it never
 * deletes a file already present at the destination that the snapshot
 * doesn't mention.
 *
 * Usage:
 *   pnpm restore:workspace -- --scope 'private:919876500001@s.whatsapp.net'
 *   pnpm restore:workspace -- --scope 'group:120363000000000001@g.us'
 *   pnpm restore:workspace -- --scope organisers
 *   pnpm restore:workspace -- --scope internal
 *
 * The scope string is exactly `scope/types.ts`'s `serializeScope` form —
 * the same value `workspaces.scope` stores and `backup-workspaces.ts` reads
 * back, so there is nothing to reformat between the two scripts.
 */
import { findWorkspaceId } from "../src/workspace/repository.js";
import { restoreWorkspaceSnapshot } from "../src/workspace/backup.js";
import { workspaceRoot } from "../src/workspace/paths.js";
import { parseScope } from "../src/scope/types.js";
import {
  createR2AttachmentStore,
  isR2Configured,
} from "../src/attachments/r2.js";
import { loadConfig } from "../src/config/index.js";
import { connect } from "../src/db/index.js";
import { ConfigError, VendorError, createLogger } from "../src/lib/index.js";

function backupKey(workspaceId: string): string {
  return `workspace-backups/${workspaceId}.snapshot.gz`;
}

function readScopeArg(): string {
  const flagIndex = process.argv.indexOf("--scope");
  const value = flagIndex === -1 ? undefined : process.argv[flagIndex + 1];
  if (!value) {
    throw new ConfigError(
      "usage: pnpm restore:workspace -- --scope '<private:<jid>|group:<jid>|organisers|internal>'",
    );
  }
  return value;
}

async function main(): Promise<void> {
  const rawScope = readScopeArg();
  const scope = parseScope(rawScope);
  if (scope === null) {
    throw new ConfigError(
      `"${rawScope}" isn't a recognised scope — expected private:<jid>, group:<jid>, organisers, or internal.`,
    );
  }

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
      "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_ENDPOINT must all be set to restore a workspace",
    );
  }
  const store = createR2AttachmentStore(r2Config);

  const { db, close } = connect(config.databaseUrl);
  try {
    const workspaceId = await findWorkspaceId(db, scope);
    if (workspaceId === null) {
      process.stdout.write(
        `No workspace has ever existed for "${rawScope}" — nothing to restore.\n`,
      );
      return;
    }

    const stored = await store.get(backupKey(workspaceId));
    if (stored === null) {
      process.stdout.write(
        `No backup found for "${rawScope}" (workspace ${workspaceId}) — has backup-workspaces ever run since it was written to?\n`,
      );
      return;
    }

    const root = workspaceRoot(config.workspace.rootDir, scope);
    await restoreWorkspaceSnapshot(root, stored.body);
    process.stdout.write(
      `Restored the backup for "${rawScope}" into ${root}.\n`,
    );
  } catch (cause) {
    log.error({ err: cause, rawScope }, "restore-workspace: restore failed");
    throw cause;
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
