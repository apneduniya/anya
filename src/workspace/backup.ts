/**
 * A scope's entire workspace, serialized to one portable blob and back —
 * plan 0005 open question 7 ("anything can happen" to the host VM, ADR 0004
 * treats it as disposable, and a workspace's files live only on that VM's
 * local disk, unlike everything else here, which is either external
 * Postgres or externally-stored R2 media).
 *
 * Deliberately **not** a real `.tar` file and deliberately **no new
 * dependency** (no `tar`/`archiver` package): nothing outside this
 * codebase's own restore path ever needs to open this blob with a real
 * `tar` binary, so a self-contained format — a JSON array of
 * `{path, contentBase64}`, gzipped with Node's built-in `zlib` — is
 * genuinely sufficient and adds no new vendor surface
 * (agents/conventions/vendor-adapters.md's "adding a vendor is a decision
 * with a reason" applies just as much to a package as to a hosted service).
 *
 * Pure with respect to storage: this module only reads/writes the local
 * filesystem it's given a root for. Where the resulting blob is *kept*
 * (R2, via the already-built `AttachmentStore` port) and which scopes get
 * backed up (queried from the `workspaces` table) are both
 * `scripts/backup-workspaces.ts`'s job, not this module's.
 */
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveWithinWorkspace } from "./paths.js";
import type { Logger } from "../lib/logger.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

interface SnapshotEntry {
  readonly path: string;
  readonly contentBase64: string;
}

/**
 * Never trust a third-party payload's shape (AGENTS.md, code style) — a
 * snapshot is JSON pulled out of R2, and the parse below used to be a bare
 * `as SnapshotEntry[]` cast with zero runtime validation, before this fix.
 * `path` is checked for the traversal shape zod itself can express
 * (`z.string()` alone says nothing); `resolveWithinWorkspace` below is the
 * real, path-resolution-aware check.
 */
const snapshotEntrySchema = z.object({
  path: z.string().min(1),
  contentBase64: z.string(),
});
const snapshotSchema = z.array(snapshotEntrySchema);

/** Every regular file under `root`, as a path relative to it (POSIX
 * separators, so a snapshot taken on one OS restores correctly on another —
 * irrelevant today since this only ever runs on the one deployment host, but
 * free to get right and cheap to get wrong). Symlinks are skipped rather
 * than followed: a workspace should never legitimately contain one pointing
 * outside itself (`store.ts`'s own `realPathEscapesRoot` refuses writing
 * through one), so backing up a symlink's target would either duplicate
 * data already captured elsewhere in the same walk or, worse, silently
 * capture something outside the scope's own root into its backup. */
async function listFiles(root: string): Promise<readonly string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        found.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  }
  await walk(root);
  return found;
}

/**
 * Builds one gzipped snapshot of everything currently under `root`. Returns
 * a valid (empty-list) snapshot rather than throwing when `root` doesn't
 * exist — a scope whose `workspaces` row exists but which nothing has ever
 * written to yet (`getOrCreateWorkspaceId` doesn't create the directory;
 * only a first `store.put` does) is a normal case, not a failure.
 */
export async function buildWorkspaceSnapshot(
  root: string,
  log?: Logger,
): Promise<Buffer> {
  const files = await listFiles(root);
  const entries: SnapshotEntry[] = [];
  for (const relativePath of files) {
    const data = await fs.readFile(path.join(root, relativePath));
    entries.push({
      path: relativePath,
      contentBase64: data.toString("base64"),
    });
  }
  const snapshot = await gzipAsync(
    Buffer.from(JSON.stringify(entries), "utf8"),
  );
  log?.info(
    { fileCount: files.length, gzippedBytes: snapshot.length },
    "workspace: snapshot built",
  );
  return snapshot;
}

/**
 * Writes every file in `snapshot` back under `root`, creating parent
 * directories as needed. **Additive, never destructive**: a file present on
 * disk but absent from the snapshot is left untouched. This is a deliberate
 * choice, not an oversight — the one real use case (restoring a scope onto a
 * fresh host after the old one was lost) always restores into an empty
 * root, where the distinction is moot; a restore run by mistake against a
 * non-empty root should not also delete things the snapshot never captured.
 *
 * **Validated before anything is written, not trusted** — a real,
 * confirmed path-traversal bug lived here until this fix: `entry.path` was
 * joined onto `root` and written with no check at all that the result
 * stayed inside it, and the snapshot itself was cast (`as SnapshotEntry[]`)
 * rather than parsed, so a corrupted or tampered blob at this scope's own
 * R2 key (`scripts/restore-workspace.ts`'s real input) could write
 * attacker-controlled bytes to an arbitrary path on the host with the
 * deploy user's own permissions — reproduced directly with an entry path of
 * `"../outside-victim.txt"` before this fix. Every entry is now zod-parsed
 * and every path re-validated with the same `resolveWithinWorkspace` check
 * every other write path in this module already uses; the whole restore is
 * refused (nothing is written) rather than silently skipping just the bad
 * entry, since a snapshot containing even one such entry indicates real
 * tampering or corruption worth stopping on rather than partially trusting.
 */
export async function restoreWorkspaceSnapshot(
  root: string,
  snapshot: Buffer,
  log?: Logger,
): Promise<void> {
  const raw = await gunzipAsync(snapshot);
  const parsed = snapshotSchema.safeParse(JSON.parse(raw.toString("utf8")));
  if (!parsed.success) {
    log?.error(
      { issueCount: parsed.error.issues.length },
      "workspace: refusing to restore — snapshot did not match the expected shape",
    );
    throw new Error(
      `restoreWorkspaceSnapshot: snapshot did not match the expected shape (${parsed.error.issues.length} issue(s))`,
    );
  }
  const entries = parsed.data;

  const resolved: {
    readonly absolutePath: string;
    readonly entry: SnapshotEntry;
  }[] = [];
  for (const entry of entries) {
    const validation = resolveWithinWorkspace(root, entry.path);
    if (!validation.ok) {
      log?.error(
        { reason: validation.reason },
        "workspace: refusing to restore — an entry path does not resolve inside the workspace root",
      );
      throw new Error(
        `restoreWorkspaceSnapshot: refusing to restore — entry path "${entry.path}" does not resolve inside the workspace root (${validation.reason})`,
      );
    }
    resolved.push({ absolutePath: validation.absolutePath, entry });
  }

  for (const { absolutePath, entry } of resolved) {
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(
      absolutePath,
      Buffer.from(entry.contentBase64, "base64"),
    );
  }
  log?.info({ fileCount: resolved.length }, "workspace: snapshot restored");
}
