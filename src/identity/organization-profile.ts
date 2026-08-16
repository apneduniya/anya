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
import type { CapabilityKey } from "./capabilities.js";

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
   * Not validated anywhere: nothing checks that the ranks across one
   * profile's own tiers are actually distinct (rank isn't DB-unique by
   * design — real sibling tiers of equal standing are a valid case, see
   * `role_tiers.rank`'s own doc comment), or that a value is non-negative
   * even though that same comment calls rank 0 "the most privileged tier and
   * nothing can sit above it". A profile author is trusted to keep this
   * right by hand.
   */
  readonly rank?: number;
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
