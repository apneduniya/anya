/**
 * The final step of identity resolution: given a triggered message from a
 * chat Anya recognises, what can this sender actually do? Supersedes the old
 * flat-role `resolveRole` (ADR 0008) — replaced by a capability *set*, since
 * fully custom tier names mean there is no fixed role name left to resolve to.
 *
 * Deliberately takes only `isFromOrganiserDm` and `isFromCreatorJid` as
 * special-case context, not "is this the configured group" too: `src/index.ts`
 * already gates on `isFromConfiguredGroup || isFromOrganiserDm || ...` before
 * this is ever called, so by the time we're here, "neither bypass identity"
 * already implies "the configured group." Re-checking it here would be dead
 * code.
 */
import {
  CAPABILITY_KEYS,
  resolveCapabilities,
  type CapabilityKey,
} from "./capabilities.js";
import type { Organization } from "./organization.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import type { Jid } from "../transport/types.js";

export interface AccessContext {
  /** Is this a DM from the pre-configured organiser JID (config.whatsapp.organiserDmJid)? */
  readonly isFromOrganiserDm: boolean;
  /** Is this a DM from one of `config.whatsapp.creatorJids`? Real, elevated
   * authority — deliberately separate from `organizations.creatorContacts`
   * (presentation-only, grants nothing, unchanged by this field's
   * existence). Gets the exact same unconditional capability bypass the
   * organiser DM gets, below. */
  readonly isFromCreatorJid: boolean;
  /** `null` if no organization has been seeded yet (identity/organization.ts). */
  readonly organization: Organization | null;
  readonly contactJid: Jid;
  /** Present only when the triggering action is scoped to one domain. */
  readonly domainId?: string;
}

/**
 * The organiser DM and any configured creator JID (`ANYA_CREATOR_JIDS`) are
 * both trusted unconditionally — every capability key, not a lookup against
 * any tier. That trust comes from config, not from the grants table, on
 * purpose: it must keep working even before an organization is seeded or if
 * the grants table is empty or misconfigured, so the person setting things up
 * is never locked out of the very system they're setting up. A creator gets
 * one thing more than this, but not here — `tools/roles/server.ts`'s
 * `checkAuthority` separately skips its rank check for a creator specifically
 * (see `AgentTurnInput.isCreator`'s own doc comment).
 *
 * Otherwise, an unseeded organization resolves to no capabilities at all —
 * safe by default, not a crash — and a seeded one delegates to
 * `resolveCapabilities`.
 */
export async function resolveAccess(
  db: Db,
  ctx: AccessContext,
  log?: Logger,
): Promise<ReadonlySet<CapabilityKey>> {
  // Both bypasses, both fully logged: `isFromCreatorJid` is ADR 0018's real
  // authority tier (from unified-scope-model) and the logging is from the
  // comprehensive-logging pass on main. Neither side had both.
  if (ctx.isFromOrganiserDm || ctx.isFromCreatorJid) {
    log?.debug(
      {
        contactJid: ctx.contactJid,
        via: ctx.isFromCreatorJid ? "creator-jid" : "organiser-dm",
      },
      "access: resolved via an unconditional DM bypass — full capability set",
    );
    return new Set(CAPABILITY_KEYS);
  }
  if (ctx.organization === null) {
    log?.debug(
      { contactJid: ctx.contactJid },
      "access: no organization seeded yet — resolved to an empty capability set",
    );
    return new Set();
  }
  const capabilities = await resolveCapabilities(
    db,
    ctx.organization.id,
    ctx.contactJid,
    ctx.domainId,
    log,
  );
  log?.debug(
    {
      organizationId: ctx.organization.id,
      contactJid: ctx.contactJid,
      domainId: ctx.domainId,
      capabilityCount: capabilities.size,
    },
    "access: resolved via role-grant capabilities",
  );
  return capabilities;
}
