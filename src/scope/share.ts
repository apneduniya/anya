/**
 * Turning "share that with the design leads" into a `scope_grants` row.
 *
 * Two jobs, deliberately split from `grants.ts` (which owns the *rules*) and
 * from the tool (which owns the *wording*):
 *
 * 1. **Resolve a human-shaped target into a subject.** The model names a group,
 *    a person, or a role in words; this turns that into a `GrantSubject` by
 *    looking it up in the database, and refuses on zero or multiple matches
 *    rather than picking one.
 * 2. **Run the share.** Load the row, work out whether the sharer reached it
 *    only through someone else's grant, ask `canShare`, and write the grant.
 *
 * **The model never supplies a JID or a uuid, and this module never accepts
 * one.** That is the whole reason resolution lives here instead of in the tool's
 * input schema. A JID is a phone number and a tier id is a primary key; a model
 * that could pass either could address a share to a person or a role that never
 * came up in the conversation, and nothing downstream would notice, because a
 * well-formed identifier looks exactly like a legitimate one. Names have to be
 * resolved against real rows, and an unresolvable name has to fail.
 *
 * **People resolve through `directory_profiles` only, never `contacts.pushName`.**
 * A push name is set by the person themselves and is not unique, so resolving a
 * share target by one would let someone rename themselves to a colleague's name
 * and receive shares intended for them. The directory is administered; a push
 * name is a claim.
 */
import { and, eq, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/index.js";
import {
  chapterGroups,
  directoryProfiles,
  memories,
  roleTiers,
} from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import {
  canShare,
  insertGrant,
  loadGrantsFor,
  type ShareRefusal,
} from "./grants.js";
import { resourceScopeOf } from "./types.js";
import type { Asker, GrantSubject } from "./types.js";
import { isEntitled } from "./visible.js";

/** What the model may ask for, in the words a person would use. */
export type ShareTarget =
  | { readonly kind: "group"; readonly label: string }
  | { readonly kind: "person"; readonly name: string }
  | { readonly kind: "role"; readonly roleSlug: string };

export type ShareFailure =
  | ShareRefusal
  /** The named target matched no row. Distinct from a refusal: nothing was
   * denied, the thing simply is not there, and the model should say so rather
   * than imply the person lacked permission. */
  | "target_not_found"
  /** Two or more rows matched the name. Never resolved by picking the first —
   * sharing with the wrong person is not recoverable by apologising. */
  | "target_ambiguous"
  /** The memory id does not exist, or is tombstoned/superseded. */
  | "memory_not_found"
  /** The sharer cannot see the row at all, by base scope or by grant. Reported
   * separately from `not_owner_and_no_capability` because it is a different
   * fact about the world: there is nothing here they could share. */
  | "not_visible_to_sharer"
  /** Retained for exhaustiveness but **no longer returned**: `internal` is now
   * refused as `not_visible_to_sharer`, because a distinct code for it was an
   * oracle — it told an unentitled caller which of three states a row was in. */
  | "scope_not_shareable";

export type ShareOutcome =
  | {
      readonly ok: true;
      /** False when an identical grant already existed. Worth distinguishing
       * so Anya can say "that's already shared" instead of implying she just
       * did something. */
      readonly created: boolean;
      readonly subject: GrantSubject;
    }
  | { readonly ok: false; readonly failure: ShareFailure };

/**
 * Case-insensitive exact match, not a fuzzy or prefix one.
 *
 * Fuzziness is right for *recall* (`memory/repository.ts` uses trigram
 * similarity deliberately) and wrong here, because the two have opposite
 * failure costs. A loose recall match shows an irrelevant row; a loose share
 * match hands a private fact to the wrong person. When a name is close but not
 * right, the correct behaviour is to say so and let the human disambiguate.
 */
function nameMatches(column: PgColumn, value: string) {
  return sql`lower(${column}) = lower(${value.trim()})`;
}

export async function resolveShareTarget(
  db: Db,
  organizationId: string,
  target: ShareTarget,
): Promise<
  | { readonly ok: true; readonly subject: GrantSubject }
  | { readonly ok: false; readonly failure: ShareFailure }
> {
  if (target.kind === "group") {
    const rows = await db
      .select({ jid: chapterGroups.jid })
      .from(chapterGroups)
      .where(
        and(
          eq(chapterGroups.organizationId, organizationId),
          nameMatches(chapterGroups.label, target.label),
        ),
      );
    return one(rows, (r) => ({ kind: "group", groupJid: r.jid as Jid }));
  }

  if (target.kind === "person") {
    const rows = await db
      .select({ contactJid: directoryProfiles.contactJid })
      .from(directoryProfiles)
      .where(
        and(
          eq(directoryProfiles.organizationId, organizationId),
          nameMatches(directoryProfiles.displayName, target.name),
        ),
      );
    return one(rows, (r) => ({ kind: "person", jid: r.contactJid as Jid }));
  }

  const rows = await db
    .select({ id: roleTiers.id })
    .from(roleTiers)
    .where(
      and(
        eq(roleTiers.organizationId, organizationId),
        nameMatches(roleTiers.slug, target.roleSlug),
      ),
    );
  return one(rows, (r) => ({ kind: "role", roleTierId: r.id }));
}

function one<T>(
  rows: readonly T[],
  toSubject: (row: T) => GrantSubject,
): { ok: true; subject: GrantSubject } | { ok: false; failure: ShareFailure } {
  if (rows.length === 0) return { ok: false, failure: "target_not_found" };
  if (rows.length > 1) return { ok: false, failure: "target_ambiguous" };
  const row = rows[0];
  if (row === undefined) return { ok: false, failure: "target_not_found" };
  return { ok: true, subject: toSubject(row) };
}

export interface ShareMemoryInput {
  readonly organizationId: string;
  readonly memoryId: string;
  readonly target: ShareTarget;
  /** Whether the sharer holds `share_scope`, resolved by the caller against
   * the **target's** domain rather than the chat's (§6b). */
  readonly hasShareCapability: boolean;
  readonly reason: string;
}

/**
 * The whole share, start to finish. Ordered so the cheapest and least
 * informative refusals come first: a failure should never leak more about a row
 * than the person already knew.
 *
 * Specifically, `memory_not_found` and `not_visible_to_sharer` are both reported
 * before the target is even resolved. Resolving first would let someone probe
 * for whether a colleague's name is in the directory by attempting shares of row
 * ids they cannot see — the refusal reason would differ, and that difference is
 * the leak.
 */
export async function shareMemory(
  db: Db,
  asker: Asker,
  input: ShareMemoryInput,
): Promise<ShareOutcome> {
  const [row] = await db
    .select({
      id: memories.id,
      scope: memories.scope,
      scopeGroupJid: memories.scopeGroupJid,
      subjectJid: memories.subjectJid,
      validTo: memories.validTo,
      forgottenReason: memories.forgottenReason,
    })
    .from(memories)
    .where(eq(memories.id, input.memoryId));

  // A superseded or tombstoned row is reported as absent rather than as
  // refused. It is gone as far as anyone outside the ledger is concerned, and
  // saying "you may not share that" would confirm it exists.
  if (
    row === undefined ||
    row.validTo !== null ||
    row.forgottenReason !== null
  ) {
    return { ok: false, failure: "memory_not_found" };
  }

  const scope = resourceScopeOf(row);
  const grants =
    (await loadGrantsFor(db, "memory", [row.id])).get(row.id) ?? [];

  // Visibility is asked twice, and the difference between the answers *is* rule
  // 4's input. There is no other way to know it: "can I see this at all" and
  // "could I see this without anyone's help" are different questions, and only
  // the second one decides whether re-sharing is allowed.
  // Visibility first, and `internal` folded into it rather than checked above.
  //
  // This file's header promises that "a failure should never leak more about a
  // row than the person already knew", and the internal check broke exactly that
  // promise: returned before entitlement, it let an unentitled caller holding
  // only an id distinguish "one of Anya's internal notes" from "exists but not
  // yours" from "doesn't exist". `isEntitled` already refuses `internal` to
  // everyone (`visible.ts`), so the separate branch bought nothing and cost the
  // property the header claims.
  const visibleAtAll = isEntitled(asker, scope, grants);
  if (!visibleAtAll) return { ok: false, failure: "not_visible_to_sharer" };
  const visibleWithoutGrants = isEntitled(asker, scope, []);

  const resolved = await resolveShareTarget(
    db,
    input.organizationId,
    input.target,
  );
  if (!resolved.ok) return { ok: false, failure: resolved.failure };

  const decision = canShare(asker, {
    scope,
    subject: resolved.subject,
    reachedViaGrantOnly: !visibleWithoutGrants,
    hasShareCapability: input.hasShareCapability,
  });
  if (!decision.allowed) {
    return { ok: false, failure: decision.refusal };
  }

  const { created } = await insertGrant(db, {
    resourceKind: "memory",
    resourceId: row.id,
    subject: resolved.subject,
    grantedByJid: asker.jid,
    reason: input.reason,
  });
  return { ok: true, created, subject: resolved.subject };
}
