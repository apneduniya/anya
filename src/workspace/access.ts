/**
 * Whether a given asker, in a given turn, may reach a scope's workspace —
 * the identical question `scope/visible.ts`'s `visibleTo` already answers for
 * memories and messages, reused rather than re-derived. A workspace is not a
 * special case: it is a resource with a base scope
 * (`private`/`group`/`organisers`/`internal`) and, optionally, grants layered
 * on top, exactly like every other scoped resource in this codebase.
 *
 * **Not a bare `visibleTo` call, though.** `visibleTo`'s `roomAllows` half
 * takes no grants argument at all, so on its own it can never let a
 * group-subject grant make a *private* workspace speakable inside that
 * group's turn. `memory/repository.ts` and `archive/repository.ts` both
 * handle this at the SQL level by OR-ing `grantedIntoGroup` onto their own
 * room clause; this is the same rule, applied to the one already-loaded
 * `grants` array a single-resource check like this one has in hand, rather
 * than a second SQL fragment. Skipping it here would be a real asymmetry: an
 * organiser could share a private workspace "with group X" and have it work
 * for DMs but silently never surface in group X itself.
 */
import type { Db } from "../db/index.js";
import { loadGrantsFor } from "../scope/grants.js";
import type { Asker, ResourceScope, TurnScope } from "../scope/types.js";
import { isEntitled, roomAllows } from "../scope/visible.js";
import { getOrCreateWorkspaceId } from "./repository.js";

/**
 * Loads the workspace's own grants (if any) and applies `visibleTo`'s two
 * questions, plus the group-grant room-widening noted above. Callers needing
 * to check many resources' worth of grants in one turn should use
 * `loadGrantsFor` directly with the batched ids; this is the single-scope
 * convenience path a per-turn tool server actually needs.
 */
export async function canAccessWorkspace(
  db: Db,
  asker: Asker,
  turn: TurnScope,
  scope: ResourceScope,
): Promise<boolean> {
  const workspaceId = await getOrCreateWorkspaceId(db, scope);
  const grantsByResource = await loadGrantsFor(db, "workspace", [workspaceId]);
  const grants = grantsByResource.get(workspaceId) ?? [];

  if (!isEntitled(asker, scope, grants)) return false;
  if (roomAllows(turn, scope)) return true;

  // Mirrors `grantedIntoGroup`: a resource shared into a specific group is
  // speakable in that group's turn regardless of the resource's own base
  // scope, as long as the asker is independently entitled (checked above).
  return (
    turn.kind === "group" &&
    grants.some(
      (grant) =>
        grant.revokedAt === null &&
        grant.subject.kind === "group" &&
        grant.subject.groupJid === turn.groupJid,
    )
  );
}
