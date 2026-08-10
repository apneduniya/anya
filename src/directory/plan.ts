/**
 * Pure diffing: given the *desired* state (this sync's matched rows) and the
 * *actual* state (existing `directory_sync`-sourced grants), compute exactly
 * what needs to change. Level-triggered, the same reconciliation model
 * `agents/architecture/reconciliation.md` already established elsewhere in
 * this codebase — read current desired state, converge, never diff against
 * a change log. This is what makes "someone's role changed" (case 7) and
 * "someone was removed" (case 6) the same rule: a grant not present in the
 * desired set gets revoked, regardless of why.
 *
 * `manual`-sourced grants never appear in `existingSyncGrants` at all — the
 * caller only passes grants with `source: "directory_sync"` in the first
 * place, so this function has no way to touch a hand-created grant even by
 * accident.
 */
import type { Jid } from "../transport/jid.js";
import type { MatchedRow } from "./matched-row.js";

export interface ExistingSyncGrant {
  readonly id: string;
  readonly contactJid: Jid;
  readonly domainId: string | null;
  readonly roleTierId: string;
}

export interface ContactUpsert {
  readonly jid: Jid;
  readonly pushName: string | null;
}

export interface ProfileUpsert {
  readonly contactJid: Jid;
  readonly displayName: string | null;
  readonly bio: string | null;
  readonly socials: Readonly<Record<string, string>>;
  readonly domainId: string | null;
  readonly roleTierId: string | null;
  readonly domainRaw: string;
  readonly roleRaw: string;
  readonly needsReview: boolean;
  readonly reviewReason: string | null;
  readonly rawSourceData: unknown;
}

export interface GrantToCreate {
  readonly contactJid: Jid;
  readonly domainId: string | null;
  readonly roleTierId: string;
}

export interface GrantToRevoke {
  readonly grantId: string;
  readonly reason: string;
}

export interface ReconciliationPlan {
  readonly contactUpserts: readonly ContactUpsert[];
  readonly profileUpserts: readonly ProfileUpsert[];
  readonly grantsToCreate: readonly GrantToCreate[];
  readonly grantsToRevoke: readonly GrantToRevoke[];
  readonly flaggedRows: readonly { rowNumber: number; reason: string }[];
}

function grantKey(
  contactJid: string,
  domainId: string | null,
  roleTierId: string,
): string {
  return `${contactJid}::${domainId ?? "org"}::${roleTierId}`;
}

export function computePlan(
  rows: readonly MatchedRow[],
  existingSyncGrants: readonly ExistingSyncGrant[],
  domainIdBySlug: ReadonlyMap<string, string>,
  roleTierIdBySlug: ReadonlyMap<string, string>,
): ReconciliationPlan {
  const contactUpserts: ContactUpsert[] = [];
  const profileUpserts: ProfileUpsert[] = [];
  const flaggedRows: { rowNumber: number; reason: string }[] = [];
  const desiredGrantKeys = new Set<string>();
  const grantsToCreate: GrantToCreate[] = [];
  const existingByKey = new Map(
    existingSyncGrants.map((g) => [
      grantKey(g.contactJid, g.domainId, g.roleTierId),
      g,
    ]),
  );

  for (const row of rows) {
    contactUpserts.push({ jid: row.contactJid, pushName: row.displayName });

    const domainId =
      row.domainSlug !== null
        ? (domainIdBySlug.get(row.domainSlug) ?? null)
        : null;
    const roleTierId =
      row.roleTierSlug !== null
        ? (roleTierIdBySlug.get(row.roleTierSlug) ?? null)
        : null;

    // Defensive: the LLM was schema-constrained to only return real slugs, so
    // this should be unreachable — but "unreachable" is not the same as
    // "cannot happen," and a stale slug→id map (e.g. a tier renamed between
    // fetching the map and here) must degrade to a flagged row, not a crash
    // or a grant against a nonexistent tier.
    const roleTierIdMissing = row.roleTierSlug !== null && roleTierId === null;
    const needsReview = row.needsReview || roleTierIdMissing;
    const reviewReason = roleTierIdMissing
      ? [row.reviewReason, `role tier slug "${row.roleTierSlug}" not found`]
          .filter(Boolean)
          .join("; ")
      : row.reviewReason;

    profileUpserts.push({
      contactJid: row.contactJid,
      displayName: row.displayName,
      bio: row.bio,
      socials: row.socials,
      domainId,
      roleTierId: roleTierIdMissing ? null : roleTierId,
      domainRaw: row.domainText,
      roleRaw: row.roleText,
      needsReview,
      reviewReason,
      rawSourceData: row.rawSourceData,
    });

    if (needsReview) {
      flaggedRows.push({
        rowNumber: row.rowNumber,
        reason: reviewReason ?? "flagged",
      });
    }

    if (roleTierId !== null && !roleTierIdMissing) {
      const key = grantKey(row.contactJid, domainId, roleTierId);
      desiredGrantKeys.add(key);
      if (!existingByKey.has(key)) {
        grantsToCreate.push({
          contactJid: row.contactJid,
          domainId,
          roleTierId,
        });
      }
    }
  }

  // Iterate the original array, not `existingByKey` — two active grants that
  // happen to share a key (a duplicate the schema deliberately allows, see
  // role_grants' own header comment on the absence of a partial-unique index)
  // collapse to one entry in the Map, which would silently drop the second
  // grant from revoke consideration forever once its key stopped being
  // desired. Every existing grant gets its own independent check here.
  const grantsToRevoke: GrantToRevoke[] = [];
  for (const grant of existingSyncGrants) {
    const key = grantKey(grant.contactJid, grant.domainId, grant.roleTierId);
    if (!desiredGrantKeys.has(key)) {
      grantsToRevoke.push({
        grantId: grant.id,
        reason: "no longer represented in the current directory sync",
      });
    }
  }

  return {
    contactUpserts,
    profileUpserts,
    grantsToCreate,
    grantsToRevoke,
    flaggedRows,
  };
}
