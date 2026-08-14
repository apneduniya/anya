/**
 * Resolves a `ResourceScope` to its own root directory, and validates any
 * relative path a caller wants to read/write inside it.
 *
 * Reuses `scope/types.ts`'s `ResourceScope` directly rather than inventing a
 * parallel "workspace scope" vocabulary — a workspace is a resource's own
 * storage the same way a memory row or a message is, so it takes the same
 * four kinds (`private`/`group`/`organisers`/`internal`) and the same grants
 * mechanism widens who may reach it (`workspace/access.ts`).
 *
 * Pure and filesystem-free: this module only computes and validates paths.
 * `workspace/store.ts` is the one place that actually touches disk.
 */
import path from "node:path";
import type { ResourceScope } from "../scope/types.js";
import { serializeScope } from "../scope/types.js";

/**
 * `serializeScope`'s own form (`private:<jid>`, `group:<jid>`, `organisers`,
 * `internal`) is already a database column value, not a filesystem-safe
 * name — a JID contains `@` and digits only, so it round-trips through a
 * directory name unchanged, but this is stated as an explicit dependency
 * rather than assumed: if `serializeScope`'s alphabet ever changes to allow
 * `/` or `..`, this function's safety assumption breaks with it.
 */
export function workspaceDirName(scope: ResourceScope): string {
  return serializeScope(scope).replace(/[/\\]/g, "_");
}

/**
 * The absolute root directory for one scope's workspace, under a configured
 * base directory. Never derived from anything a tool argument could supply —
 * callers pass the scope they already resolved from the turn's own identity,
 * the same discipline `agent/turn.ts`'s per-turn servers already follow for
 * every other closed-over identity.
 */
export function workspaceRoot(baseDir: string, scope: ResourceScope): string {
  return path.join(path.resolve(baseDir), workspaceDirName(scope));
}

export type PathValidation =
  | { readonly ok: true; readonly absolutePath: string }
  | { readonly ok: false; readonly reason: "traversal" | "empty" };

/**
 * Resolves a caller-supplied relative path against one scope's root,
 * refusing anything that would escape it.
 *
 * Two checks, not one, because a single string-normalisation pass is exactly
 * the class of bug real tools have shipped with (verified against OpenClaw's
 * own source, `chrome.ts`/`sandbox-vs-tool-policy-vs-elevated` — bind-mount
 * sources are validated both on the normalized path and again after symlink
 * resolution): `path.resolve` alone collapses a literal `../../etc/passwd`
 * correctly, but does nothing about a symlink created *inside* the workspace
 * that points outside it. The second check — resolving through
 * `fs.realpathSync` — is the caller's job in `store.ts`, since it requires
 * the path to actually exist on disk; this function only proves the
 * *requested* path, taken at face value, cannot resolve outside the root.
 */
export function resolveWithinWorkspace(
  root: string,
  relativePath: string,
): PathValidation {
  if (relativePath.length === 0) return { ok: false, reason: "empty" };

  // Absolute paths are rejected outright rather than "resolved relative to
  // root" — `path.join(root, "/etc/passwd")` on POSIX yields `root/etc/passwd`
  // (safe), but treating a caller-supplied absolute path as meaningful at all
  // invites the next caller to assume it means the literal host path it looks
  // like. A relative-only contract has no such ambiguity to invite.
  if (path.isAbsolute(relativePath)) {
    return { ok: false, reason: "traversal" };
  }

  const resolved = path.resolve(root, relativePath);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    return { ok: false, reason: "traversal" };
  }
  return { ok: true, absolutePath: resolved };
}
