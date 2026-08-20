/**
 * The `workspaces` read/write surface — resolves a scope to its stable
 * grant-referenceable id, creating the row on first use. Nothing else lives
 * here; actual file storage is `workspace/store.ts`.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { workspaces } from "../db/schema.js";
import { serializeScope, type ResourceScope } from "../scope/types.js";

/**
 * Idempotent by construction: a second call for the same scope returns the
 * same id rather than erroring or duplicating, since callers do not track
 * whether they are "the first" to touch a scope's workspace — every turn
 * that might write to it calls this the same way.
 */
export async function getOrCreateWorkspaceId(
  db: Db,
  scope: ResourceScope,
): Promise<string> {
  const key = serializeScope(scope);

  const [existing] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.scope, key));
  if (existing) return existing.id;

  const [inserted] = await db
    .insert(workspaces)
    .values({ scope: key })
    .onConflictDoNothing({ target: workspaces.scope })
    .returning({ id: workspaces.id });
  if (inserted) return inserted.id;

  // Lost a race with a concurrent first-touch of the same scope — the other
  // insert won, so read what it wrote rather than treating this as an error.
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.scope, key));
  if (!row) {
    throw new Error(
      `getOrCreateWorkspaceId: no row for scope "${key}" after a concurrent insert — the conflicting writer's transaction may not have committed yet`,
    );
  }
  return row.id;
}

/**
 * The existing id for a scope, or `null` if no workspace row exists for it
 * yet — unlike `getOrCreateWorkspaceId`, never creates one. `scripts/
 * restore-workspace.ts` needs this distinction: restoring should target a
 * scope that has actually had a workspace before, not silently mint a fresh
 * empty row for a typo'd scope and then report "no backup found" against
 * the row it just created.
 */
export async function findWorkspaceId(
  db: Db,
  scope: ResourceScope,
): Promise<string | null> {
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.scope, serializeScope(scope)));
  return row?.id ?? null;
}

export interface WorkspaceRow {
  readonly id: string;
  readonly scope: string;
}

/**
 * Every workspace that has ever been touched, for `scripts/backup-
 * workspaces.ts`'s own enumeration — there is no other way to discover which
 * scopes have a workspace at all, since `AttachmentStore` deliberately has no
 * `list()` (`attachments/types.ts`'s own header note) and the filesystem
 * alone cannot be trusted as the source of truth for what *should* exist.
 */
export async function listAllWorkspaces(db: Db): Promise<WorkspaceRow[]> {
  return await db
    .select({ id: workspaces.id, scope: workspaces.scope })
    .from(workspaces);
}
