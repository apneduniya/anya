/**
 * The `scope_grants` read/write surface (plan 0001 Phase 3).
 *
 * Grants are the *only* mechanism that widens access beyond a resource's base
 * scope, and §4.1b's four rules govern who may create one. Those rules are
 * enforced in `canShare` here rather than at the call site, so a second caller
 * cannot accidentally implement three of the four.
 *
 * `db` is a parameter, not an import (agents/conventions/typescript.md),
 * matching every other repository in this codebase.
 */
import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type PgColumn, QueryBuilder } from "drizzle-orm/pg-core";
import type { Db } from "../db/index.js";
import { scopeGrants } from "../db/schema.js";
import type { Clock } from "../lib/time.js";
import type { Jid } from "../transport/types.js";
import type { Asker, Grant, GrantSubject, ResourceScope } from "./types.js";

/** Which table a grant points at. Mirrors `grantResourceKindEnum`.
 * `"workspace"` (plan 0005 Phase A) points at `workspaces.id`, never at a
 * scope's serialized string directly — a stable row id is what lets a
 * workspace be shared exactly like a memory or a message, through this same
 * table, rather than inventing a second sharing mechanism for it. */
export type GrantResourceKind = "memory" | "message" | "workspace";

function toGrant(row: typeof scopeGrants.$inferSelect): Grant {
  return {
    subject: toSubject(row),
    grantedByJid: row.grantedByJid as Jid,
    grantedAt: row.grantedAt,
    revokedAt: row.revokedAt,
    source: "manual",
  };
}

/**
 * Throws rather than returning a partial subject when the columns contradict
 * `subject_kind`. The database CHECK makes that state unreachable, so reaching
 * it means the constraint was dropped or bypassed — which is exactly when a
 * silent fallback ("treat it as nobody", "treat it as everybody") would be at
 * its most dangerous.
 */
function toSubject(row: typeof scopeGrants.$inferSelect): GrantSubject {
  switch (row.subjectKind) {
    case "person":
      if (!row.subjectPersonJid) break;
      return { kind: "person", jid: row.subjectPersonJid as Jid };
    case "role":
      if (!row.subjectRoleTierId) break;
      return { kind: "role", roleTierId: row.subjectRoleTierId };
    case "group":
      if (!row.subjectGroupJid) break;
      return { kind: "group", groupJid: row.subjectGroupJid as Jid };
  }
  throw new Error(
    `scope_grants row ${row.id} has subject_kind="${row.subjectKind}" with no matching subject column — the scope_grants_subject_exactly_one CHECK should make this impossible`,
  );
}

/**
 * Active grants for a set of resources, keyed by resource id.
 *
 * Loaded in one query for a batch rather than per row: recall returns up to
 * `RECALL_LIMIT` rows and a per-row query would make visibility checking
 * N+1 on the hot path. Resources with no grants are simply absent from the
 * map — callers should treat a missing key as "no grants", never as an error.
 */
export async function loadGrantsFor(
  db: Db,
  resourceKind: GrantResourceKind,
  resourceIds: readonly string[],
): Promise<ReadonlyMap<string, readonly Grant[]>> {
  const byResource = new Map<string, Grant[]>();
  if (resourceIds.length === 0) return byResource;

  const rows = await db
    .select()
    .from(scopeGrants)
    .where(
      and(
        eq(scopeGrants.resourceKind, resourceKind),
        inArray(scopeGrants.resourceId, [...resourceIds]),
        isNull(scopeGrants.revokedAt),
      ),
    );

  for (const row of rows) {
    const existing = byResource.get(row.resourceId);
    if (existing) existing.push(toGrant(row));
    else byResource.set(row.resourceId, [toGrant(row)]);
  }
  return byResource;
}

export type ShareRefusal =
  | "not_owner_and_no_capability"
  | "target_group_not_joined"
  | "reached_via_grant_only";

export type ShareDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly refusal: ShareRefusal };

export interface ShareRequest {
  /** The resource's own scope, which decides who counts as its owner. */
  readonly scope: ResourceScope;
  /** Who the sharer wants to open it up to. */
  readonly subject: GrantSubject;
  /** True when the sharer can see this resource **only** because someone
   * already granted it to them — rule 4's input. Computed by the caller, which
   * is the only place that knows whether the base scope alone sufficed. */
  readonly reachedViaGrantOnly: boolean;
  /** Holds `share_scope`, resolved against the **target's** domain, not the
   * chat's (§6b, "authority is resolved against the action's target"). */
  readonly hasShareCapability: boolean;
}

/**
 * §4.1b's four rules, in one place. Returns *why* it refused rather than a
 * bare boolean, because the three refusals need different things said to the
 * person — "you can't share this" and "you're not in that group yourself" are
 * not the same message.
 */
export function canShare(asker: Asker, request: ShareRequest): ShareDecision {
  // Rule 4 first, because it overrides everything else: second-hand access is
  // never re-sharable, no matter what capability the sharer holds elsewhere.
  // Checking it last would let a `share_scope` holder launder a grant they
  // themselves only received.
  if (request.reachedViaGrantOnly) {
    return { allowed: false, refusal: "reached_via_grant_only" };
  }

  // Rule 3 — attenuation. Sharing into a group the sharer is not in would hand
  // out access they do not themselves hold, which is the whole point of the
  // rule and the reason cross-group sharing is safe at all.
  if (
    request.subject.kind === "group" &&
    !asker.groupJids.has(request.subject.groupJid)
  ) {
    return { allowed: false, refusal: "target_group_not_joined" };
  }

  // **There is deliberately no equivalent rule for `role`, and the asymmetry is
  // load-bearing rather than an omission.**
  //
  // Rule 3 above exists because a group *is a room*: sharing into one makes the
  // content speakable there, which is a wider disclosure surface than a
  // non-member has, so it would be a way to leak into a room you cannot see.
  // A role is not a room. A role grant widens *entitlement only* — provably, not
  // by convention: `grantedIntoGroup` matches `subject_kind = 'group'` and
  // nothing else, so no role grant can make anything speakable anywhere new.
  //
  // And a "you may only share with a role you hold" rule would block the obvious
  // legitimate case — an ordinary member handing something to the organisers.
  // Requiring them to be an organiser first gets the direction exactly backwards.

  // Rule 1 — the subject may always share their own record. Consent, not
  // permission: gating this would contradict the project's non-negotiable that
  // a person's record is theirs.
  const isOwnRecord =
    request.scope.kind === "private" && request.scope.ownerJid === asker.jid;
  if (isOwnRecord) return { allowed: true };

  // Rule 2 — everything else needs the capability. A `group` scope has no
  // personal owner, so "anyone who can read it" would mean everyone.
  if (!request.hasShareCapability) {
    return { allowed: false, refusal: "not_owner_and_no_capability" };
  }
  return { allowed: true };
}

export interface InsertGrantInput {
  readonly resourceKind: GrantResourceKind;
  readonly resourceId: string;
  readonly subject: GrantSubject;
  readonly grantedByJid: Jid;
  readonly reason: string;
}

/**
 * Idempotent per `(resource, subject)` — plan 0001 S35: two people sharing the
 * same row with the same group must not produce two rows, or revoking one
 * would leave the other quietly granting access.
 *
 * Implemented as a guarded conditional insert rather than an `onConflict`,
 * because the natural key spans three nullable columns and a partial unique
 * index over them would need one index per subject kind. Returns whether *this*
 * call created the grant, so a caller can tell "shared" from "already shared".
 */
export async function insertGrant(
  db: Db,
  input: InsertGrantInput,
): Promise<{ readonly created: boolean }> {
  const subjectMatch = subjectColumnsMatch(input.subject);

  return await db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: scopeGrants.id })
      .from(scopeGrants)
      .where(
        and(
          eq(scopeGrants.resourceKind, input.resourceKind),
          eq(scopeGrants.resourceId, input.resourceId),
          isNull(scopeGrants.revokedAt),
          subjectMatch,
        ),
      )
      .limit(1);
    if (existing.length > 0) return { created: false };

    await tx.insert(scopeGrants).values({
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      ...subjectColumns(input.subject),
      grantedByJid: input.grantedByJid,
      reason: input.reason,
    });
    return { created: true };
  });
}

/**
 * Revokes every active grant on one resource — what `forgetMemory` calls
 * (plan 0001 S32).
 *
 * Without this, tombstoning a memory left its shares active: the row stops
 * being visible through its base scope while a grant keeps pointing at it, so
 * "forget this" would silently fail to un-share. Returns the count so the
 * caller can say what actually happened rather than assuming.
 */
export async function revokeGrantsForResource(
  db: Db,
  clock: Clock,
  resourceKind: GrantResourceKind,
  resourceId: string,
): Promise<number> {
  const revoked = await db
    .update(scopeGrants)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(scopeGrants.resourceKind, resourceKind),
        eq(scopeGrants.resourceId, resourceId),
        isNull(scopeGrants.revokedAt),
      ),
    )
    .returning({ id: scopeGrants.id });
  return revoked.length;
}

/** The three subject columns for an insert — exactly one non-null, matching
 * what the database CHECK requires. */
function subjectColumns(subject: GrantSubject) {
  switch (subject.kind) {
    case "person":
      return {
        subjectKind: "person" as const,
        subjectPersonJid: subject.jid,
        subjectRoleTierId: null,
        subjectGroupJid: null,
      };
    case "role":
      return {
        subjectKind: "role" as const,
        subjectPersonJid: null,
        subjectRoleTierId: subject.roleTierId,
        subjectGroupJid: null,
      };
    case "group":
      return {
        subjectKind: "group" as const,
        subjectPersonJid: null,
        subjectRoleTierId: null,
        subjectGroupJid: subject.groupJid,
      };
  }
}

/** The same three columns as a WHERE clause, for the idempotency check. */
function subjectColumnsMatch(subject: GrantSubject) {
  switch (subject.kind) {
    case "person":
      return and(
        eq(scopeGrants.subjectKind, "person"),
        eq(scopeGrants.subjectPersonJid, subject.jid),
      );
    case "role":
      return and(
        eq(scopeGrants.subjectKind, "role"),
        eq(scopeGrants.subjectRoleTierId, subject.roleTierId),
      );
    case "group":
      return and(
        eq(scopeGrants.subjectKind, "group"),
        eq(scopeGrants.subjectGroupJid, subject.groupJid),
      );
  }
}

/**
 * The two SQL fragments recall and archive splice into their `WHERE` clause, so
 * a granted row is *fetched* rather than filtered in afterwards.
 *
 * Post-filtering cannot work here: grants **widen** access, so a row the base
 * scope excludes is never in the result set to be re-admitted. It has to be
 * part of the WHERE.
 *
 * **Built through the query builder, not as hand-written `sql`, and that is not
 * a style preference.** The first version of these fragments was raw SQL using
 * `= ANY(${array})`, and it was broken in two ways at once, both found by
 * `grants.live.test.ts` on its first run against a real Postgres:
 *
 * 1. drizzle interpolates a JS array as a *comma-separated placeholder list*,
 *    not as one array parameter, so a one-element list rendered `ANY(($1))` —
 *    a scalar where an array belongs.
 * 2. An empty list interpolated to nothing at all, rendering `ANY(())`, a bare
 *    **syntax error** that took down every recall query, not just the grant
 *    branch. (An earlier comment here claimed `ANY('{}')` was "reliably false".
 *    That was never true of what this code actually emitted.)
 *
 * `inArray` and `exists` cannot make either mistake, and the correlated
 * reference needs no table alias because `scope_grants` is never the outer table
 * in either caller.
 */
const qb = new QueryBuilder();

/** Shared skeleton: an active grant on this resource, plus whatever narrows it
 * to the right subject. Empty subject lists contribute no branch at all rather
 * than an always-false comparison — "reaches nobody" must deny by omission. */
function grantExists(
  resourceKind: GrantResourceKind,
  resourceIdColumn: PgColumn,
  subjectMatch: SQL | undefined,
) {
  if (subjectMatch === undefined) return sql`false`;
  return exists(
    qb
      .select({ one: sql`1` })
      .from(scopeGrants)
      .where(
        and(
          eq(scopeGrants.resourceKind, resourceKind),
          eq(scopeGrants.resourceId, resourceIdColumn),
          isNull(scopeGrants.revokedAt),
          subjectMatch,
        ),
      ),
  );
}

/**
 * The room-half fragment: is this resource shared *into* this specific group?
 *
 * Distinct from `grantedToAsker` and deliberately not folded into it, because
 * they answer §4's two different questions. `grantedToAsker` answers "may this
 * person know it" and looks at everything the asker holds. This answers "may it
 * be said in this room" and looks only at the room, ignoring the asker
 * entirely — a private row shared into a group is speakable there even by
 * someone whose own grants have nothing to do with it, because the *room* is
 * what was widened.
 *
 * Conflating the two would break §4.1's promote flow in a subtle direction: the
 * grant would widen who may know the row while the room still forbade saying
 * it, so an approved "share it here" would silently do nothing.
 */
export function grantedIntoGroup(
  resourceKind: GrantResourceKind,
  resourceIdColumn: PgColumn,
  groupJid: Jid,
) {
  return grantExists(
    resourceKind,
    resourceIdColumn,
    and(
      eq(scopeGrants.subjectKind, "group"),
      eq(scopeGrants.subjectGroupJid, groupJid),
    ),
  );
}

/** What grant matching actually reads. Narrower than `Asker` on purpose:
 * organiser status is a *base-scope* rule (it opens the `organisers` scope) and
 * confers no grant, so accepting the full `Asker` here would imply it mattered
 * and force every caller to invent a value for it. */
export type GrantAsker = Pick<Asker, "jid" | "groupJids" | "roleTierIds">;

export function grantedToAsker(
  resourceKind: GrantResourceKind,
  resourceIdColumn: PgColumn,
  asker: GrantAsker,
) {
  const groups = [...asker.groupJids];
  const tiers = [...asker.roleTierIds];

  return grantExists(
    resourceKind,
    resourceIdColumn,
    or(
      // Always present: an asker is always exactly one person.
      and(
        eq(scopeGrants.subjectKind, "person"),
        eq(scopeGrants.subjectPersonJid, asker.jid),
      ),
      groups.length > 0
        ? and(
            eq(scopeGrants.subjectKind, "group"),
            inArray(scopeGrants.subjectGroupJid, groups),
          )
        : undefined,
      tiers.length > 0
        ? and(
            eq(scopeGrants.subjectKind, "role"),
            inArray(scopeGrants.subjectRoleTierId, tiers),
          )
        : undefined,
    ),
  );
}
