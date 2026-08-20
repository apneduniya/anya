/**
 * Upserts an `OrganizationProfile` into `organizations`/`domains`/`role_tiers`/
 * `chapter_groups` — extracted out of `scripts/seed-organization.ts` so
 * `src/transport/mock/fixtures.ts` (the local testing environment's own
 * self-contained seed) shares the exact same upsert logic instead of a
 * hand-copied twin that could drift from it.
 *
 * Idempotent by natural key (organization slug; domain/tier slug and group JID
 * scoped to that organization) — re-running with an edited profile is the
 * intended workflow, not a one-shot script.
 *
 * **`groups` converges; `domains` and `roleTiers` only accumulate.** That
 * asymmetry is deliberate, not an oversight:
 *
 * - `chapter_groups` is pure runtime routing config. Nothing foreign-keys to
 *   it, and its rows are read straight into the gate that decides whether Anya
 *   answers at all (`identity/groups.ts` → `agent/handle-message.ts`). A row
 *   left behind after its profile entry was deleted is an authorised
 *   destination the config file no longer mentions — the profile would be
 *   lying about where she is live, with no signal anywhere and no remedy short
 *   of hand-editing the database. Same reasoning as the `category ?? null`
 *   note below, one level up: at the row instead of the field.
 * - `domains` and `role_tiers` are referenced by `role_grants` and
 *   `directory_profiles`. Deleting a domain would cascade into people's actual
 *   permissions, so it stays an explicit human act (AGENTS.md rule 10 is about
 *   converging on desired state, not about making every table's removal path
 *   implicit). Extending convergence there needs its own decision.
 */
import { and, eq, notInArray } from "drizzle-orm";
import type { Db } from "../db/index.js";
import {
  chapterGroups,
  domains,
  organizations,
  roleTiers,
} from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import {
  assertValidRoleTierRanks,
  findDuplicateRoleTierRanks,
  type DuplicateRankTiers,
  type OrganizationProfile,
} from "./organization-profile.js";
import type { Organization } from "./organization.js";

/** A `chapter_groups` row this seed removed because the profile no longer
 * lists it. Returned rather than logged so the caller decides how to report —
 * `scripts/seed-organization.ts` prints it, `transport/mock/fixtures.ts`
 * ignores it — and this stays a plain DB function with no logger dependency. */
export interface RemovedGroup {
  readonly jid: string;
  readonly label: string;
}

export interface SeedResult {
  readonly organization: Organization;
  readonly removedGroups: readonly RemovedGroup[];
  /** Tiers sharing a rank (`organization-profile.ts`'s own doc comment —
   * informational, never an error). Same "return data, caller decides how to
   * report" treatment as `removedGroups` above. */
  readonly duplicateRanks: readonly DuplicateRankTiers[];
}

/** The transaction handle drizzle hands `db.transaction`'s callback. Derived
 * from `Db` rather than named directly so it cannot drift from it. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * One transaction for the whole seed, because the group half both writes and
 * *deletes*: without it, each statement commits on its own, and a connection
 * dropped between the upserts and the delete would leave the new rows applied
 * and the stale ones still live — a seed that printed `fatal:` but had
 * silently changed where Anya answers. All-or-nothing means a failed seed is
 * always a no-op, and the fix is re-running the same command.
 *
 * The org/domain/tier upserts are inside it too. They were individually
 * idempotent before, so this is not a behaviour change for them so much as
 * one honest boundary instead of four independent ones.
 *
 * `assertValidRoleTierRanks` runs *before* the transaction opens at all — a
 * malformed rank is a config problem, not a DB problem, so it never gets the
 * chance to become a raw Postgres error and an aborted transaction.
 * `findDuplicateRoleTierRanks` is pure and DB-free too; computed here rather
 * than inside `seedWithinTransaction` since neither needs a `Tx`.
 */
export async function seedOrganizationProfile(
  db: Db,
  profile: OrganizationProfile,
): Promise<SeedResult> {
  assertValidRoleTierRanks(profile);
  const duplicateRanks = findDuplicateRoleTierRanks(profile);
  const result = await db.transaction((tx) =>
    seedWithinTransaction(tx, profile),
  );
  return { ...result, duplicateRanks };
}

async function seedWithinTransaction(
  tx: Tx,
  profile: OrganizationProfile,
): Promise<Omit<SeedResult, "duplicateRanks">> {
  const creatorContacts = [...(profile.creatorContacts ?? [])];
  const [org] = await tx
    .insert(organizations)
    .values({
      slug: profile.slug,
      name: profile.name,
      timezone: profile.timezone,
      creatorContacts,
    })
    .onConflictDoUpdate({
      target: organizations.slug,
      set: { name: profile.name, timezone: profile.timezone, creatorContacts },
    })
    .returning();
  if (!org) throw new Error("organization upsert returned no row");

  for (const domain of profile.domains) {
    await tx
      .insert(domains)
      .values({
        organizationId: org.id,
        slug: domain.slug,
        name: domain.name,
        category: domain.category,
      })
      .onConflictDoUpdate({
        target: [domains.organizationId, domains.slug],
        // `?? null`, not the bare optional. Drizzle's `mapUpdateSet` strips
        // `undefined` keys from the SET clause, so an omitted `category`
        // wasn't "clear it" — it was "leave whatever is already there". A
        // declarative profile is supposed to converge: deleting `category`
        // from the file and re-seeding silently left the old value in the
        // database forever, with no way to clear it short of hand-editing.
        set: { name: domain.name, category: domain.category ?? null },
      });
  }

  for (const tier of profile.roleTiers) {
    // `name`/`capabilities` are fully replaced on every re-seed already —
    // that's the header's "roleTiers only accumulate" note talking about the
    // *row* (a tier is never deleted just because a profile dropped it,
    // unlike a `chapter_groups` row), not about any field inside it merging.
    // `rank` follows that same full-replacement rule whenever a value *is*
    // given — there's no "additive" reading of authority rank, so a changed
    // rank must actually apply, on both insert and conflict.
    //
    // Passed bare (`tier.rank`, not `?? 100`, not a conditional spread):
    // drizzle strips an `undefined`-valued key from both the INSERT and the
    // `onConflictDoUpdate` SET clause it builds (verified directly against
    // both drizzle's own source and its generated SQL) — the opposite
    // conclusion from `category` just above, which forces `?? null`
    // specifically *to* clear a dropped field on reseed. Omitting `rank`
    // deliberately does NOT do that: a fresh tier gets the schema's own
    // default (100), but an *existing* tier's stored rank is left exactly as
    // it was. Resetting an authority rank to 100 just because a later profile
    // edit happened to omit the line would silently flatten a hierarchy
    // someone deliberately set up — worse than leaving it alone. If a tier's
    // rank should actually change, that has to be a new, explicit value;
    // omission is never read as "reset it".
    const shared = {
      name: tier.name,
      capabilities: tier.capabilities,
      rank: tier.rank,
    };
    await tx
      .insert(roleTiers)
      .values({ organizationId: org.id, slug: tier.slug, ...shared })
      .onConflictDoUpdate({
        target: [roleTiers.organizationId, roleTiers.slug],
        set: shared,
      });
  }

  // `undefined` and `[]` are NOT the same thing here, and conflating them is
  // how a convergence fix turns into a worse bug than the one it fixes.
  // `groups` is optional (`organization-profile.ts`) — a profile written
  // before ADR 0013, or one that simply doesn't configure groups, omits it
  // entirely and means "I have nothing to say about groups", so we touch
  // nothing. An explicit `groups: []` is a statement: "no groups", and
  // converges to zero rows like any other value would.
  if (profile.groups === undefined)
    return { organization: org, removedGroups: [] };

  // Normalise every JID *before* writing anything. Convergence is a set
  // comparison on this column, so an un-normalised JID doesn't just store
  // untidily — it defeats the natural key outright: a profile entry pasted out
  // of a log with a trailing space would insert a *second* row alongside the
  // tidy one, and neither would then be deleted, which is the exact bug this
  // reconciliation exists to prevent. `identity/groups.ts` already normalises
  // on the way back out for the same reason.
  //
  // Validating here also moves a malformed JID's failure from silent to loud:
  // it used to seed a row that `getChapterGroups` skipped at boot with a log
  // line nobody reads, i.e. "Anya is mysteriously deaf in that group". Now the
  // seed refuses, at the moment the operator is looking at the file.
  const desired = profile.groups.map((group) => {
    try {
      return { ...group, jid: toJid(group.jid) as string };
    } catch {
      throw new Error(
        `group "${group.label}" has an unusable JID "${group.jid}" — a WhatsApp group JID ends in @g.us`,
      );
    }
  });

  const desiredJids = new Set<string>();
  for (const group of desired) {
    let domainId: string | null = null;
    if (group.domainSlug) {
      const domainRow = await tx.query.domains.findFirst({
        where: and(
          eq(domains.organizationId, org.id),
          eq(domains.slug, group.domainSlug),
        ),
      });
      if (!domainRow) {
        throw new Error(
          `group "${group.label}" references unknown domain slug "${group.domainSlug}" — add it to profile.domains first`,
        );
      }
      domainId = domainRow.id;
    }

    const audienceTiers = [...(group.audienceTiers ?? [])];
    await tx
      .insert(chapterGroups)
      .values({
        organizationId: org.id,
        jid: group.jid,
        label: group.label,
        domainId,
        audienceTiers,
      })
      .onConflictDoUpdate({
        target: [chapterGroups.organizationId, chapterGroups.jid],
        set: { label: group.label, domainId, audienceTiers },
      });
    desiredJids.add(group.jid);
  }

  // Delete-what's-missing, after the upserts so a JID *edit* reads as a move
  // (new row written, old row dropped) rather than a delete-then-recreate that
  // would briefly leave the organization with no groups at all. Ordering it
  // last also keeps the destructive step behind every throwing path above
  // (bad JID, unknown domain slug) — belt and braces with the surrounding
  // transaction, which would roll it back anyway.
  //
  // The empty-set branch exists because `notInArray(col, [])` is not a
  // universally-true predicate in drizzle — an empty `IN ()` list is invalid
  // SQL, so the condition has to be dropped rather than passed through.
  const removedGroups = await tx
    .delete(chapterGroups)
    .where(
      desiredJids.size > 0
        ? and(
            eq(chapterGroups.organizationId, org.id),
            notInArray(chapterGroups.jid, [...desiredJids]),
          )
        : eq(chapterGroups.organizationId, org.id),
    )
    .returning({ jid: chapterGroups.jid, label: chapterGroups.label });

  return { organization: org, removedGroups };
}
