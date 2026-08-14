/**
 * "Who can see this?" — S32's own question, and until now nothing could answer
 * it.
 *
 * That gap had a visible cost. Asked whether something was still shared, Anya
 * answered from conversation history — in one case asserting a fact was "already
 * out there" when the grant had been revoked — because there was no way to
 * check. A prompt rule telling her to re-check is worth little when there is
 * nothing to re-check *with*.
 *
 * **Everything is rendered as a name, never a JID.** A WhatsApp JID is a phone
 * number, so an answer listing raw JIDs would leak contact details to whoever
 * asked, in exchange for information they already had. People resolve through
 * `directory_profiles`, and anyone unmatched becomes `anonymousLabel`'s stable
 * pseudonym rather than a number.
 *
 * Visibility is checked before anything is described, and it is the **full**
 * two-axis check, not just entitlement. Otherwise this becomes an oracle: ask
 * about an id you cannot see and the shape of the refusal tells you whether the
 * row exists and who it belongs to. A caller who cannot see the row is told only
 * that they cannot see it.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import {
  chapterGroups,
  directoryProfiles,
  memories,
  roleTiers,
} from "../db/schema.js";
import { anonymousLabel } from "../agent/untrusted.js";
import type { Jid } from "../transport/types.js";
import { loadGrantsFor } from "./grants.js";
import { resourceScopeOf } from "./types.js";
import type { Asker, ResourceScope, TurnScope } from "./types.js";
import { visibleTo } from "./visible.js";

export type AudienceResult =
  | { readonly ok: false; readonly reason: "not_found_or_not_visible" }
  | {
      readonly ok: true;
      /** The base scope, in words a person would use. */
      readonly baseAudience: string;
      /** One line per active share, already resolved to names. Empty means the
       * row has never been shared, which is itself worth saying plainly. */
      readonly sharedWith: readonly string[];
    };

function describeBase(scope: ResourceScope, groupLabel: string | null): string {
  switch (scope.kind) {
    case "private":
      return "only you";
    case "group":
      return groupLabel === null
        ? "everyone in the group it was recorded in"
        : `everyone in ${groupLabel}`;
    case "organisers":
      return "the organisers";
    case "internal":
      // Unreachable in practice: `visibleTo` refuses `internal` to everyone, so
      // the caller never gets this far. Handled rather than asserted, since the
      // switch has to be exhaustive and a lie here would be worse than a
      // clumsy phrase.
      return "nobody — it's one of my own notes";
  }
}

export async function describeAudience(
  db: Db,
  asker: Asker,
  turn: TurnScope,
  memoryId: string,
  /** Passed in rather than read off the row: `memories` carries no organization
   * column — a memory belongs to a person, and the deployment has exactly one
   * org (ADR 0008). The caller's turn already resolved it. */
  organizationId: string | null,
): Promise<AudienceResult> {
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
    .where(eq(memories.id, memoryId));

  if (
    row === undefined ||
    row.validTo !== null ||
    row.forgottenReason !== null
  ) {
    return { ok: false, reason: "not_found_or_not_visible" };
  }

  const scope = resourceScopeOf(row);
  const grants =
    (await loadGrantsFor(db, "memory", [row.id])).get(row.id) ?? [];

  // Same refusal for "does not exist", "not yours", and "not sayable here" —
  // three different truths deliberately collapsed into one answer, because the
  // difference between them is exactly what a prober is fishing for.
  if (!visibleTo(asker, turn, scope, grants)) {
    return { ok: false, reason: "not_found_or_not_visible" };
  }

  const groupLabel =
    scope.kind === "group"
      ? await labelForGroup(db, scope.groupJid, organizationId)
      : null;

  const sharedWith: string[] = [];
  for (const grant of grants) {
    if (grant.revokedAt !== null) continue;
    switch (grant.subject.kind) {
      case "group":
        sharedWith.push(
          (await labelForGroup(db, grant.subject.groupJid, organizationId)) ??
            "a group you're in",
        );
        break;
      case "person":
        sharedWith.push(
          await labelForPerson(db, grant.subject.jid, organizationId),
        );
        break;
      case "role":
        sharedWith.push(
          (await labelForRole(db, grant.subject.roleTierId)) ??
            "everyone holding a role",
        );
        break;
    }
  }

  return {
    ok: true,
    baseAudience: describeBase(scope, groupLabel),
    sharedWith,
  };
}

async function labelForGroup(
  db: Db,
  groupJid: Jid,
  organizationId: string | null,
): Promise<string | null> {
  if (organizationId === null) return null;
  const [row] = await db
    .select({ label: chapterGroups.label })
    .from(chapterGroups)
    .where(
      and(
        eq(chapterGroups.organizationId, organizationId),
        eq(chapterGroups.jid, groupJid),
      ),
    );
  return row?.label ?? null;
}

/** Never returns the JID. An unmatched person becomes a stable pseudonym, which
 * is enough to say "one other person" without handing over a phone number. */
async function labelForPerson(
  db: Db,
  jid: Jid,
  organizationId: string | null,
): Promise<string> {
  if (organizationId !== null) {
    const [row] = await db
      .select({ displayName: directoryProfiles.displayName })
      .from(directoryProfiles)
      .where(
        and(
          eq(directoryProfiles.organizationId, organizationId),
          eq(directoryProfiles.contactJid, jid),
        ),
      );
    if (row?.displayName) return row.displayName;
  }
  return anonymousLabel(jid);
}

async function labelForRole(
  db: Db,
  roleTierId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ name: roleTiers.name })
    .from(roleTiers)
    .where(eq(roleTiers.id, roleTierId));
  return row ? `everyone who is ${row.name}` : null;
}
