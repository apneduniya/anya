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
   * Deliberately no rank/inheritance between tiers (ADR 0008's rejected
   * alternative) — list every key a tier needs explicitly, even ones that
   * "obviously" a more senior tier would also want.
   */
  readonly capabilities: Partial<Record<CapabilityKey, boolean>>;
}

export interface OrganizationProfile {
  readonly slug: string;
  readonly name: string;
  readonly timezone: string;
  readonly domains: readonly DomainProfile[];
  readonly roleTiers: readonly RoleTierProfile[];
}
