/**
 * Real filesystem operations for one scope's workspace — the only file in
 * this module that touches disk. `paths.ts`'s `resolveWithinWorkspace`
 * proves a *requested* path cannot resolve outside the root; this file adds
 * the second check that requires the path to actually exist: resolving
 * through symlinks via `fs.realpath`, since a symlink created *inside* the
 * workspace pointing outside it passes a pure string check but not this one
 * (verified against OpenClaw's own real fix for this exact bug — see
 * `paths.ts`'s header note).
 */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveWithinWorkspace, workspaceRoot } from "./paths.js";
import type { ResourceScope } from "../scope/types.js";

export class WorkspaceQuotaExceededError extends Error {
  constructor(
    readonly scope: string,
    readonly quotaBytes: number,
  ) {
    super(`workspace "${scope}" is at or over its ${quotaBytes}-byte quota`);
    this.name = "WorkspaceQuotaExceededError";
  }
}

export class WorkspacePathViolationError extends Error {
  constructor(readonly requestedPath: string) {
    super(`"${requestedPath}" resolves outside its workspace`);
    this.name = "WorkspacePathViolationError";
  }
}

/**
 * Returns `true` only if `candidate` genuinely resolves, through real
 * symlinks, to somewhere *outside* `root`. Two "safe" cases are deliberately
 * **not** flagged as escapes, and both matter:
 *
 * 1. **`root` itself doesn't exist yet** (a scope that's never been written
 *    to) — nothing has been created for this scope at all, so there is
 *    nothing to escape from. Callers treat this as an ordinary not-found,
 *    the same as any other missing file.
 * 2. **`candidate` (or an ancestor up to, but not past, `root`) doesn't exist
 *    yet** — the common case for a write's parent directory, or a read of a
 *    file that was simply never created in an otherwise-real workspace. The
 *    walk stops exactly at `root`'s own boundary rather than continuing
 *    upward into `baseDir` and beyond, which is what a naive walk-to-the-
 *    nearest-existing-ancestor gets wrong: `baseDir` is real and exists, but
 *    it is *shared* ancestry above every scope, not something to validate a
 *    single scope's path against.
 *
 * Only a candidate that **does** exist, and whose real (symlink-resolved)
 * path lands outside `root`'s own real path, is an actual escape — the
 * concrete case being a symlink created inside the workspace pointing
 * elsewhere, which a pure string/normalisation check cannot catch (verified
 * against OpenClaw's own real fix for this exact bug — see `paths.ts`'s
 * header note).
 */
async function realPathEscapesRoot(
  root: string,
  candidate: string,
): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    return false; // Case 1 — nothing under this scope exists yet.
  }
  const realRootWithSep = realRoot.endsWith(path.sep)
    ? realRoot
    : realRoot + path.sep;

  let cursor = candidate;
  for (;;) {
    if (cursor === root) return false; // Case 2 — stop at the scope boundary.
    try {
      const real = await fs.realpath(cursor);
      return real !== realRoot && !real.startsWith(realRootWithSep);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return false; // reached a filesystem root; nothing to check
      cursor = parent;
    }
  }
}

async function ensureRoot(root: string): Promise<void> {
  await fs.mkdir(root, { recursive: true });
}

/** Sum of file sizes under `root`, non-recursive-directory-aware (walks
 * subdirectories). Used to enforce the per-scope quota before a write, not
 * as a billing-grade accounting mechanism — good enough to refuse the write
 * that would cross the line, not to the byte. */
async function currentUsageBytes(root: string): Promise<number> {
  let total = 0;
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
        const stat = await fs.stat(full).catch(() => null);
        if (stat) total += stat.size;
      }
    }
  }
  await walk(root);
  return total;
}

export interface WorkspaceStore {
  put(relativePath: string, data: Buffer): Promise<void>;
  get(relativePath: string): Promise<Buffer | null>;
  deleteFile(relativePath: string): Promise<void>;
  list(relativeDir: string): Promise<readonly string[]>;
  usageBytes(): Promise<number>;
}

/**
 * Opens the store for one scope's workspace. `baseDir`/`quotaBytes` are
 * parameters, not a `config` import, matching every other module here
 * (`agents/conventions/typescript.md`).
 */
export function openWorkspaceStore(
  baseDir: string,
  quotaBytes: number,
  scope: ResourceScope,
): WorkspaceStore {
  const root = workspaceRoot(baseDir, scope);
  const scopeLabel = path.basename(root);

  /** Throws only on a genuine escape; a path that's simply never been
   * written is a normal, non-throwing result — the caller's own `fs` call
   * (readFile/readdir) is what reports "not found", via its own ENOENT. */
  async function resolveExisting(relativePath: string): Promise<string> {
    const validated = resolveWithinWorkspace(root, relativePath);
    if (!validated.ok) throw new WorkspacePathViolationError(relativePath);
    if (await realPathEscapesRoot(root, validated.absolutePath)) {
      throw new WorkspacePathViolationError(relativePath);
    }
    return validated.absolutePath;
  }

  return {
    async put(relativePath, data) {
      const validated = resolveWithinWorkspace(root, relativePath);
      if (!validated.ok) throw new WorkspacePathViolationError(relativePath);

      await ensureRoot(root);
      // Checked before write, not after — a quota enforced by rolling back
      // an already-written file is a race with itself; refusing the write
      // up front is the only version of this that cannot leave a
      // partially-over-quota workspace behind.
      const usage = await currentUsageBytes(root);
      if (usage + data.length > quotaBytes) {
        throw new WorkspaceQuotaExceededError(scopeLabel, quotaBytes);
      }

      const parentDir = path.dirname(validated.absolutePath);
      if (await realPathEscapesRoot(root, parentDir)) {
        throw new WorkspacePathViolationError(relativePath);
      }
      // The leaf itself, not just its parent — found in review 2026-08-14:
      // `get`/`deleteFile`/`list` all check the fully-resolved *target*
      // path, but `put` previously checked only the parent directory. A
      // pre-existing symlink sitting at `relativePath` (its parent
      // legitimately inside `root`, only the leaf itself resolving
      // elsewhere) would let `fs.writeFile` below write straight through it
      // to whatever the symlink points at, outside the workspace entirely.
      // Nothing in this codebase's own write paths currently creates such a
      // symlink, so this was latent rather than directly reachable today —
      // still a real asymmetry against this module's own "every write and
      // read path" claim, worth closing before anything ever does place one
      // inside a workspace.
      if (await realPathEscapesRoot(root, validated.absolutePath)) {
        throw new WorkspacePathViolationError(relativePath);
      }
      await fs.mkdir(parentDir, { recursive: true });
      await fs.writeFile(validated.absolutePath, data);
    },

    async get(relativePath) {
      const absolutePath = await resolveExisting(relativePath);
      return await fs.readFile(absolutePath).catch(() => null);
    },

    async deleteFile(relativePath) {
      const validated = resolveWithinWorkspace(root, relativePath);
      if (!validated.ok) throw new WorkspacePathViolationError(relativePath);
      if (await realPathEscapesRoot(root, validated.absolutePath)) {
        throw new WorkspacePathViolationError(relativePath);
      }
      // Deletion validates the path shape but tolerates a target that
      // doesn't exist (or whose parent doesn't) — deleting an already-gone
      // file is not an error, same posture `attachments/`'s own delete takes.
      await fs
        .unlink(validated.absolutePath)
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
    },

    async list(relativeDir) {
      const validated = resolveWithinWorkspace(
        root,
        relativeDir.length === 0 ? "." : relativeDir,
      );
      if (!validated.ok) throw new WorkspacePathViolationError(relativeDir);
      if (await realPathEscapesRoot(root, validated.absolutePath)) {
        throw new WorkspacePathViolationError(relativeDir);
      }
      return await fs
        .readdir(validated.absolutePath)
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return [];
          throw err;
        });
    },

    async usageBytes() {
      return await currentUsageBytes(root);
    },
  };
}

/** Deterministic, filesystem-safe id for a scope — used only where a bare
 * string key is needed (e.g. a browser profile's own directory name inside
 * a workspace) and the serialized scope itself is too long or contains
 * characters a caller would rather not carry through unrelated tooling. Not
 * used by `put`/`get`/`list` above, which work in scope-relative paths
 * directly. */
export function scopeFingerprint(scope: ResourceScope): string {
  return createHash("sha256")
    .update(JSON.stringify(scope))
    .digest("hex")
    .slice(0, 16);
}
