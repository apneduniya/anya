/**
 * The typed shape of an organization's profile — "config.ts, easy to select"
 * (ADR 0008), reconciled with genuine per-organization flexibility: the
 * *shape* below is fixed and typed; its *contents* are data, one file per
 * organization, loaded once by `scripts/seed-organization.ts`.
 *
 * This is the only place `CapabilityKey` and organization structure meet —
 * a profile file is the concrete answer to "what capabilities does each of
 * this organization's tiers actually have."
 */
import { ConfigError } from "../lib/errors.js";
import type { CapabilityKey } from "./capabilities.js";

/**
 * `role_tiers.rank`'s real bounds — mirrored by hand from `db/schema.ts`'s
 * column definition (a Postgres `integer`/`int4`, `notNull().default(100)`)
 * since there's no way to import a literal out of drizzle's schema builder.
 * If that column ever changes, these must change with it.
 *
 * `ROLE_TIER_RANK_MAX` is Postgres's real `int4` ceiling (`2^31 - 1`) — a
 * value above it doesn't get clamped or rejected client-side (confirmed:
 * `PgInteger` has no range check, and both `Number.isInteger`/
 * `Number.isSafeInteger` return `true` for it, since it's far below JS's own
 * safe-integer ceiling), it reaches the driver and Postgres itself rejects it
 * with `22003 numeric_value_out_of_range` — a different failure than the
 * `22P02 invalid_input_syntax` a non-integer rank gets. `ROLE_TIER_RANK_MIN`
 * is `0`, matching this file's own `rank` doc comment below ("rank 0 is the
 * most privileged tier and nothing can sit above it") — not enforced by
 * Postgres today, only by `assertValidRoleTierRanks`.
 */
export const ROLE_TIER_RANK_MIN = 0;
export const ROLE_TIER_RANK_MAX = 2_147_483_647;

/** `db/schema.ts`'s own `role_tiers.rank` column default — mirrored here so
 * `findDuplicateRoleTierRanks` can compute the *effective* rank of a tier that
 * omits the field, the same value a first insert actually gets. */
export const DEFAULT_ROLE_TIER_RANK = 100;

export interface DomainProfile {
  readonly slug: string;
  readonly name: string;
  /** Free-text, unenforced (ADR 0008) — e.g. "tech"/"non-tech" for GDG. */
  readonly category?: string;
}

export interface RoleTierProfile {
  readonly slug: string;
  readonly name: string;
  /**
   * Only the keys this tier is granted need appear; omitted keys are `false`.
   * Deliberately no *capability* rank/inheritance between tiers (ADR 0008's
   * rejected alternative) — list every key a tier needs explicitly, even
   * ones that "obviously" a more senior tier would also want. Not to be
   * confused with `rank` below, a completely different mechanism this
   * paragraph predates.
   */
  readonly capabilities: Partial<Record<CapabilityKey, boolean>>;
  /**
   * Numerically lower = more senior — `role-authority.ts`'s own authority
   * bound for `manage_roles`: you may only assign a tier *strictly below*
   * your own best rank, never equal or above (the Discord rule this
   * codebase copies). Unrelated to the capability note above; a tier can
   * hold every capability in the catalog and still have no authority to
   * assign roles if every tier shares one rank.
   *
   * Optional. On a tier's *first insert*, omitting it applies the schema's
   * own `role_tiers.rank` default (100) — which was, in practice, every tier
   * in every real profile before this field existed, since nothing ever set
   * it. That default makes `manage_roles` structurally inert regardless of
   * who holds it: nothing ever ranks below anything else, so nobody can ever
   * assign any tier at all. Set explicit, distinct values (lower for more
   * senior tiers) if `manage_roles` is meant to actually do anything.
   *
   * On a *re-seed* of a tier that already exists, omitting it does something
   * different: it leaves the stored rank exactly as it was, not "reset to
   * 100" — `seed-profile.ts`'s tier loop has the mechanism and the reasoning
   * (silently flattening a hierarchy someone deliberately set up, just
   * because a later edit happened to drop the line, is worse than leaving it
   * alone). Only a new, explicit value ever changes a tier's rank once it
   * has one.
   *
   * `assertValidRoleTierRanks` (below) rejects a non-integer or
   * out-of-`[0, ROLE_TIER_RANK_MAX]` value before it ever reaches the DB.
   * Still *not* validated, deliberately: whether ranks across a profile's own
   * tiers are actually distinct — `role_tiers.rank` isn't DB-unique by design
   * (real sibling tiers of equal standing are a valid case, see that column's
   * own doc comment), so `findDuplicateRoleTierRanks` only ever reports a tie
   * as information for the caller to print, never an error.
   */
  readonly rank?: number;
}

/** One rank value two or more tiers in the same profile share — informational
 * only (see `findDuplicateRoleTierRanks`'s own doc comment for why this can
 * never be a hard error). */
export interface DuplicateRankTiers {
  readonly rank: number;
  readonly tierSlugs: readonly string[];
}

/**
 * Throws `ConfigError` if any tier's explicit `rank` is not a whole number
 * within `[ROLE_TIER_RANK_MIN, ROLE_TIER_RANK_MAX]` — before
 * `seedOrganizationProfile` ever opens a DB transaction, so a malformed
 * profile never reaches Postgres at all (closing the `22P02`/`22003` raw
 * driver-error class this function exists to prevent; see the module header
 * on `ROLE_TIER_RANK_MAX`). A tier that omits `rank` entirely is always
 * valid — nothing to check, the DB's own default applies.
 *
 * Every bad tier is collected into one message, not just the first found —
 * matching `config/index.ts`'s `loadConfig` (one fix-and-rerun instead of
 * fix-one-rerun-repeat). `typeof rank !== "number"` is checked explicitly,
 * not just `Number.isInteger`, because `scripts/seed-organization.ts` loads a
 * profile via a bare `unknown` cast — nothing at runtime actually guarantees
 * a malformed profile file handed a number where one is typed.
 */
export function assertValidRoleTierRanks(profile: OrganizationProfile): void {
  const issues: string[] = [];
  for (const tier of profile.roleTiers) {
    if (tier.rank === undefined) continue;
    if (typeof tier.rank !== "number" || !Number.isInteger(tier.rank)) {
      issues.push(
        `  roleTiers.${tier.slug}.rank: must be a whole number, got ${JSON.stringify(tier.rank)}`,
      );
    } else if (
      tier.rank < ROLE_TIER_RANK_MIN ||
      tier.rank > ROLE_TIER_RANK_MAX
    ) {
      issues.push(
        `  roleTiers.${tier.slug}.rank: must be between ${ROLE_TIER_RANK_MIN} and ${ROLE_TIER_RANK_MAX} (Postgres's own integer column range), got ${tier.rank}`,
      );
    }
  }
  if (issues.length > 0) {
    throw new ConfigError(
      `Invalid role tier rank(s) in profile "${profile.slug}":\n${issues.join("\n")}`,
      { organizationSlug: profile.slug },
    );
  }
}

/**
 * Tiers that would land on the same rank — grouped by *effective* rank
 * (`tier.rank ?? DEFAULT_ROLE_TIER_RANK`, the value a first insert actually
 * gets), so two tiers that both omit `rank` are correctly reported as a tie
 * too, not silently skipped. Never throws: a shared rank is a valid, deliberate
 * design (`role_tiers.rank`'s own doc comment — "sibling tiers of equal
 * standing"), only ever informational for the caller to print (see
 * `RemovedGroup` in `seed-profile.ts` for the identical "return data, don't
 * log or throw" precedent this follows).
 *
 * Disclosed limitation: on a *re-seed*, an omitted rank actually means "leave
 * whatever's already in the DB" (`seed-profile.ts`'s tier loop), which this
 * pure, DB-free function can't see — so this reads the profile *file* only,
 * not guaranteed final DB state after a re-seed. Good enough for the dominant
 * case (a fresh org, or an internally-consistent profile) without adding a DB
 * round-trip to what's just a warning.
 */
export function findDuplicateRoleTierRanks(
  profile: OrganizationProfile,
): readonly DuplicateRankTiers[] {
  const bySlugsAtRank = new Map<number, string[]>();
  for (const tier of profile.roleTiers) {
    const effectiveRank = tier.rank ?? DEFAULT_ROLE_TIER_RANK;
    const existing = bySlugsAtRank.get(effectiveRank);
    if (existing) existing.push(tier.slug);
    else bySlugsAtRank.set(effectiveRank, [tier.slug]);
  }
  return [...bySlugsAtRank.entries()]
    .filter(([, tierSlugs]) => tierSlugs.length > 1)
    .map(([rank, tierSlugs]) => ({ rank, tierSlugs }));
}

export interface GroupProfile {
  readonly jid: string;
  readonly label: string;
  /** One of `domains[].slug` above, or omitted for an org-wide group (a
   * leadership group spanning every domain, or the general members group). */
  readonly domainSlug?: string;
  /**
   * Which tiers this group's members are *expected* to hold — presentation
   * only (tone calibration in `agent/context.ts`), never an access check.
   * e.g. `["top_lead", "domain_lead", "core"]` for a leadership group,
   * `["member"]` for the general chapter-wide group. Omit if there's no
   * particular audience to name.
   */
  readonly audienceTiers?: readonly string[];
}

export interface OrganizationProfile {
  readonly slug: string;
  readonly name: string;
  readonly timezone: string;
  readonly domains: readonly DomainProfile[];
  readonly roleTiers: readonly RoleTierProfile[];
  /**
   * Contact JIDs of the person/people who set Anya up for this organization —
   * presentation-only (agents/product/persona.md's "Creator" concept). Omit
   * or leave empty if nobody should get the honorific. Never a capability:
   * it only ever changes how `agent/context.ts` describes the sender to the
   * model, nothing about what they're permitted to do.
   */
  readonly creatorContacts?: readonly string[];
  /**
   * Every WhatsApp group Anya listens in for this organization — replaces a
   * single `WHATSAPP_GROUP_JID` env var. A message from a group not listed
   * here is not addressed to Anya at all, same as today's single-group gate.
   *
   * The **complete** desired set, unlike `domains`/`roleTiers` above: removing
   * an entry and re-running `pnpm seed:org` deletes that `chapter_groups` row,
   * so this list is always the honest answer to "where is Anya live". Omitting
   * the key entirely means "don't manage groups here" and touches nothing;
   * `groups: []` means "no groups" and removes them all. See
   * `identity/seed-profile.ts` for why groups converge and the other two
   * tables don't.
   */
  readonly groups?: readonly GroupProfile[];
}
