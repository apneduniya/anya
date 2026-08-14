/**
 * `visibleTo` — the one visibility predicate. Replaces the three
 * hand-maintained copies plan 0001 found (`memory/repository.ts:160-176`,
 * `archive/repository.ts:95-97`, `archive/repository.ts:175-177`), which had
 * already drifted apart from each other.
 *
 * Visibility is **two independent questions**, and both must be yes:
 *
 * 1. **Is this person entitled to it?** — `isEntitled`. Base scope, plus any
 *    active grant.
 * 2. **May it be said in this room?** — `roomAllows`. Entitlement alone is
 *    not enough, and this is the half that is easy to miss: if someone's own
 *    private memory (recorded in their DM) were injected into a turn running
 *    in the group, Anya would be entitled to know it and would then say it
 *    out loud to forty people. The asker is entitled; the room is not.
 *
 * The rule the second half enforces, stated once: **content may flow to an
 * equal or narrower room, never a broader one.** A group fact may be
 * repeated in a DM to a member of that group (narrowing). A private fact may
 * never surface in a group (broadening). This is not a refinement of the
 * first check — it is a different property, and no amount of correct
 * entitlement logic implies it.
 *
 * Pure: no database, no clock, no config. Everything it needs arrives as
 * arguments, so every branch below is directly testable.
 */
import type { Asker, Grant, ResourceScope, TurnScope } from "./types.js";

/**
 * Question 1 — entitlement.
 *
 * **`private` has no override.** Not for an organiser, not for a Creator.
 * Decided 2026-08-12 (plan 0001 §6 Q1) and consistent with
 * `agents/architecture/memory.md`'s own scope table, which has always said
 * `private` means "the subject, and Anya" — the organiser bypass that was in
 * `memory/repository.ts` was broader than the document it implemented.
 * `organizations.creatorContacts` is likewise not consulted here: it is
 * documented as presentation-only (`db/schema.ts:194`) and must stay that
 * way, or the persona layer starts carrying authority.
 */
export function isEntitled(
  asker: Asker,
  scope: ResourceScope,
  grants: readonly Grant[] = [],
): boolean {
  // Checked before the switch: an `internal` row is Anya's own note and has
  // no human audience at all, so not even a grant can expose it. Putting
  // this first makes that unconditional rather than something a later
  // `hasActiveGrant` call could quietly undo.
  if (scope.kind === "internal") return false;

  if (hasActiveGrant(asker, grants)) return true;

  switch (scope.kind) {
    case "private":
      return scope.ownerJid === asker.jid;
    case "group":
      // Membership is read from the asker *now*, never from anything stored
      // on the row when it was written — plan 0001 finding D9 and scenario
      // S6: leaving a group must remove access to what was said in it.
      return asker.groupJids.has(scope.groupJid);
    case "organisers":
      return asker.isOrganiser;
  }
}

/**
 * Question 2 — the room.
 *
 * A DM is the narrowest room there is, so anything the asker is entitled to
 * may be said there. A group is broader than every DM, so only content
 * already scoped to *that* group may be said in it.
 */
export function roomAllows(turn: TurnScope, scope: ResourceScope): boolean {
  if (scope.kind === "internal") return false;
  if (turn.kind === "dm") return true;
  return scope.kind === "group" && scope.groupJid === turn.groupJid;
}

/** Both halves. This is what call sites should use; the two parts are
 * exported only so tests can pin each property separately. */
export function visibleTo(
  asker: Asker,
  turn: TurnScope,
  scope: ResourceScope,
  grants: readonly Grant[] = [],
): boolean {
  return isEntitled(asker, scope, grants) && roomAllows(turn, scope);
}

/**
 * A grant is active only while `revokedAt` is null. Revocation is
 * deliberately not retroactive over already-delivered copies — plan 0001
 * scenario S13: once bytes have been sent to someone's DM they are a copy,
 * not a live reference, and no predicate here can recall them. What this
 * does guarantee is that no *future* read succeeds.
 */
function hasActiveGrant(asker: Asker, grants: readonly Grant[]): boolean {
  for (const grant of grants) {
    if (grant.revokedAt !== null) continue;
    switch (grant.subject.kind) {
      case "person":
        if (grant.subject.jid === asker.jid) return true;
        break;
      case "role":
        // Role grants gain *and* lose effect as tiers change, which an
        // enumerated list of people cannot do (plan 0001, S14/S15) — the
        // reason to prefer them wherever a role exists.
        if (asker.roleTierIds.has(grant.subject.roleTierId)) return true;
        break;
      case "group":
        if (asker.groupJids.has(grant.subject.groupJid)) return true;
        break;
    }
  }
  return false;
}
