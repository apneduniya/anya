/**
 * The DB-facing half of plan 0001 §6b — granting/revoking a role tier from
 * chat, and the directory-profile upsert that replaces `directory/`'s sync
 * pipeline for a single onboarded person (plan 0003, operator decision
 * 2026-08-13: chat-managed, DB-backed, "completely handled by anya with no
 * hard coded").
 *
 * `db`/`clock` are parameters, not imports (agents/conventions/typescript.md).
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { ANYA_CONTACT_JID } from "../transport/repository.js";
import type { Db } from "../db/index.js";
import {
  chapterGroups,
  contacts,
  directoryProfiles,
  domains,
  groupParticipants,
  roleGrants,
  roleTiers,
} from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import type { Jid } from "../transport/types.js";

export interface ResolvedGroupTarget {
  readonly jid: Jid;
  readonly domainId: string | null;
}

/** Case-insensitive **exact** match, never fuzzy — the same rule
 * `scope/share.ts`'s `nameMatches` applies and for the identical reason: a
 * loose match here would let a bulk role grant land on the wrong 40 people. */
export async function resolveGroupTargetByLabel(
  db: Db,
  organizationId: string,
  label: string,
  log?: Logger,
): Promise<
  | { readonly ok: true; readonly group: ResolvedGroupTarget }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous" }
> {
  const rows = await db.query.chapterGroups.findMany({
    where: eq(chapterGroups.organizationId, organizationId),
  });
  const matches = rows.filter((r) => r.label.trim().toLowerCase() === label.trim().toLowerCase());
  if (matches.length === 0) {
    log?.debug({ organizationId, label }, "roles: group target lookup by label found no match");
    return { ok: false, reason: "not_found" };
  }
  if (matches.length > 1) {
    log?.debug(
      { organizationId, label, matchCount: matches.length },
      "roles: group target lookup by label was ambiguous",
    );
    return { ok: false, reason: "ambiguous" };
  }
  const match = matches[0];
  if (!match) return { ok: false, reason: "not_found" };
  return {
    ok: true,
    group: { jid: match.jid as Jid, domainId: match.domainId },
  };
}

export async function resolvePersonTargetByName(
  db: Db,
  organizationId: string,
  name: string,
  log?: Logger,
): Promise<
  | { readonly ok: true; readonly contactJid: Jid }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous" }
> {
  // Filtered in application code rather than a SQL `lower()` predicate: this
  // table is small (one row per chapter member), matching the same posture
  // the group lookup above takes.
  const displayNames = await db
    .select({
      contactJid: directoryProfiles.contactJid,
      displayName: directoryProfiles.displayName,
    })
    .from(directoryProfiles)
    .where(eq(directoryProfiles.organizationId, organizationId));
  const matches = displayNames.filter(
    (r) => (r.displayName ?? "").trim().toLowerCase() === name.trim().toLowerCase(),
  );
  // Never logs `name`/`displayName` themselves — a person's real name, not
  // safe to put in a structured log field (AGENTS.md's PII posture).
  if (matches.length === 0) {
    log?.debug({ organizationId }, "roles: person target lookup by name found no match");
    return { ok: false, reason: "not_found" };
  }
  if (matches.length > 1) {
    log?.debug(
      { organizationId, matchCount: matches.length },
      "roles: person target lookup by name was ambiguous",
    );
    return { ok: false, reason: "ambiguous" };
  }
  const match = matches[0];
  if (!match) return { ok: false, reason: "not_found" };
  return { ok: true, contactJid: match.contactJid as Jid };
}

function tokenize(value: string): readonly string[] {
  return value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/**
 * `resolvePersonTargetByName`'s exact match, loosened for `recall`'s `about`
 * parameter only — never used for `grant_role`/`revoke_role`, which keep the
 * exact-match resolver above on purpose (a mis-targeted role grant is a real
 * security incident; a mis-targeted *read* just returns the wrong bio or
 * nothing, which is why the two are allowed to behave differently). Added
 * 2026-08-21 after live testing showed the exact resolver failing on this
 * chapter's real directory data: display names are auto-imported WhatsApp
 * push names with course/branch text appended ("Krish Goenka BTech TIU"),
 * and nobody actually types the whole string when asking about someone.
 *
 * Same shape every comparable contact-search feature uses (Slack's
 * `@mention`, Discord's user search, "call John" on a phone) — tokenized
 * prefix matching, never full-string fuzzy/phonetic matching: every word in
 * the query must prefix-match some word in the candidate's display name, in
 * any order. "Krish" matches "Krish Goenka BTech TIU" (first word); "Krish
 * Goenka" also matches (both words); a single common word like "TIU" alone
 * matches many people and correctly falls into the ambiguous path rather
 * than guessing.
 *
 * Tries the exact resolver first — an exact match is always the safer,
 * preferred answer when one exists, and an exact *ambiguity* is returned
 * as-is rather than further loosened (loosening an already-ambiguous exact
 * match cannot un-ambiguate it, only add more candidates).
 */
export async function resolvePersonTargetByNameLoose(
  db: Db,
  organizationId: string,
  name: string,
  log?: Logger,
): Promise<
  | {
      readonly ok: true;
      readonly contactJid: Jid;
      readonly displayName: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "ambiguous";
      readonly candidateNames?: readonly string[];
    }
> {
  const exact = await resolvePersonTargetByName(db, organizationId, name, log);
  if (exact.ok) {
    const displayNames = await db
      .select({ displayName: directoryProfiles.displayName })
      .from(directoryProfiles)
      .where(
        and(
          eq(directoryProfiles.organizationId, organizationId),
          eq(directoryProfiles.contactJid, exact.contactJid),
        ),
      )
      .limit(1);
    return {
      ok: true,
      contactJid: exact.contactJid,
      displayName: displayNames[0]?.displayName ?? name,
    };
  }
  if (exact.reason === "ambiguous") return exact;

  const queryTokens = tokenize(name);
  if (queryTokens.length === 0) return { ok: false, reason: "not_found" };

  const rows = await db
    .select({
      contactJid: directoryProfiles.contactJid,
      displayName: directoryProfiles.displayName,
    })
    .from(directoryProfiles)
    .where(eq(directoryProfiles.organizationId, organizationId));

  const matches = rows.filter((r) => {
    const nameTokens = tokenize(r.displayName ?? "");
    return queryTokens.every((qt) => nameTokens.some((nt) => nt.startsWith(qt)));
  });

  // Never logs `name`/`displayName` themselves — a person's real name, not
  // safe to put in a structured log field (AGENTS.md's PII posture).
  if (matches.length === 0) {
    log?.debug({ organizationId }, "roles: loose person target lookup found no match");
    return { ok: false, reason: "not_found" };
  }
  if (matches.length > 1) {
    log?.debug(
      { organizationId, matchCount: matches.length },
      "roles: loose person target lookup was ambiguous",
    );
    // Capped, not because the data is sensitive (this directory is already
    // readable via `roster`/`recall`'s own group listings) but so a single
    // very generic token can't dump the whole chapter into a chat reply.
    return {
      ok: false,
      reason: "ambiguous",
      candidateNames: matches.slice(0, 8).map((m) => m.displayName ?? m.contactJid),
    };
  }
  const match = matches[0];
  if (!match) return { ok: false, reason: "not_found" };
  return {
    ok: true,
    contactJid: match.contactJid as Jid,
    displayName: match.displayName ?? name,
  };
}

export async function resolveDomainBySlug(
  db: Db,
  organizationId: string,
  slug: string,
  log?: Logger,
): Promise<string | null> {
  const [row] = await db
    .select({ id: domains.id })
    .from(domains)
    .where(and(eq(domains.organizationId, organizationId), eq(domains.slug, slug)));
  if (!row) {
    log?.debug({ organizationId, slug }, "roles: domain slug lookup found no match");
  }
  return row?.id ?? null;
}

export interface ResolvedRoleTier {
  readonly id: string;
  readonly rank: number;
}

export async function resolveRoleTierBySlug(
  db: Db,
  organizationId: string,
  slug: string,
  log?: Logger,
): Promise<ResolvedRoleTier | null> {
  const [row] = await db
    .select({ id: roleTiers.id, rank: roleTiers.rank })
    .from(roleTiers)
    .where(
      and(
        eq(roleTiers.organizationId, organizationId),
        eq(roleTiers.slug, slug.trim().toLowerCase()),
      ),
    );
  if (!row) {
    log?.debug({ organizationId, slug }, "roles: role-tier slug lookup found no match");
  }
  return row ?? null;
}

/**
 * Every contact currently in a group, excluding Anya's own synthetic contact
 * (plan 0001, R11 — she is never a candidate for a role grant) and upserting
 * a bare `contacts` row for anyone missing one (R12), so the grant insert
 * below never fails on a foreign key mid-bulk.
 */
export async function listCurrentGroupMembers(
  db: Db,
  groupJid: Jid,
  log?: Logger,
): Promise<readonly Jid[]> {
  const rows = await db
    .select({ contactJid: groupParticipants.contactJid })
    .from(groupParticipants)
    .where(and(eq(groupParticipants.groupJid, groupJid), isNull(groupParticipants.leftAt)));
  const jids = rows.map((r) => r.contactJid as Jid).filter((jid) => jid !== ANYA_CONTACT_JID);
  if (jids.length > 0) {
    await db
      .insert(contacts)
      .values(jids.map((jid) => ({ jid })))
      .onConflictDoNothing({ target: contacts.jid });
  }
  log?.debug(
    { groupJid, memberCount: jids.length },
    "roles: listed current group members for a bulk role action",
  );
  return jids;
}

export interface BulkGrantResult {
  readonly granted: number;
  readonly alreadyHeld: number;
}

/**
 * Additive only (plan 0001, R2) — this function only ever inserts, never
 * revokes, so a bulk grant can never demote someone who already holds a
 * higher tier. R3 (idempotent) is satisfied by checking for an existing
 * active grant of this *exact* tier before inserting, not by comparing rank.
 *
 * One transaction (R13/R14): a 200-person bulk grant is all-or-nothing, so a
 * failure partway never leaves the group half-granted.
 */
export async function bulkGrantRole(
  db: Db,
  clock: Clock,
  args: {
    readonly organizationId: string;
    readonly contactJids: readonly Jid[];
    readonly roleTierId: string;
    readonly domainId: string | null;
    readonly grantedBy: Jid;
    readonly reason: string;
  },
  log?: Logger,
): Promise<BulkGrantResult> {
  const result = await db.transaction(async (tx) => {
    const existing = await tx
      .select({ contactJid: roleGrants.contactJid })
      .from(roleGrants)
      .where(
        and(
          eq(roleGrants.organizationId, args.organizationId),
          eq(roleGrants.roleTierId, args.roleTierId),
          isNull(roleGrants.revokedAt),
          inArray(roleGrants.contactJid, [...args.contactJids]),
        ),
      );
    const alreadyHeld = new Set(existing.map((r) => r.contactJid));
    const toGrant = args.contactJids.filter((jid) => !alreadyHeld.has(jid));

    if (toGrant.length > 0) {
      await tx.insert(roleGrants).values(
        toGrant.map((contactJid) => ({
          organizationId: args.organizationId,
          contactJid,
          domainId: args.domainId,
          roleTierId: args.roleTierId,
          reason: args.reason,
          grantedBy: args.grantedBy,
          grantedAt: clock(),
          source: "manual" as const,
        })),
      );
    }

    return { granted: toGrant.length, alreadyHeld: alreadyHeld.size };
  });
  // Logged after the transaction resolves, not inside it — this reflects a
  // real committed change, never a write that could still roll back.
  log?.info(
    {
      organizationId: args.organizationId,
      roleTierId: args.roleTierId,
      domainId: args.domainId,
      grantedBy: args.grantedBy,
      granted: result.granted,
      alreadyHeld: result.alreadyHeld,
    },
    "roles: bulk role grant applied",
  );
  return result;
}

/**
 * Revokes only `source: "manual"` grants (plan 0001, R16/R20) — a
 * `directory_sync`-sourced grant may only ever be revoked by a re-sync
 * finding the person no longer in its desired state (ADR 0009), never by a
 * chat command, or a bulk "remove everyone's core" here could silently
 * fight the next scheduled sync.
 */
export async function bulkRevokeRole(
  db: Db,
  clock: Clock,
  args: {
    readonly organizationId: string;
    readonly contactJids: readonly Jid[];
    readonly roleTierId: string;
  },
  log?: Logger,
): Promise<number> {
  const rows = await db
    .update(roleGrants)
    .set({ revokedAt: clock() })
    .where(
      and(
        eq(roleGrants.organizationId, args.organizationId),
        eq(roleGrants.roleTierId, args.roleTierId),
        eq(roleGrants.source, "manual"),
        isNull(roleGrants.revokedAt),
        inArray(roleGrants.contactJid, [...args.contactJids]),
      ),
    )
    .returning({ id: roleGrants.id });
  log?.info(
    {
      organizationId: args.organizationId,
      roleTierId: args.roleTierId,
      revoked: rows.length,
    },
    "roles: bulk role revoke applied",
  );
  return rows.length;
}

/**
 * Upserts a `directory_profiles` row for one person — the chat-driven
 * replacement for `directory/`'s Google Sheets sync (plan 0003). Never
 * touches `role_grants`; a person's tier is a separate, deliberate act via
 * {@link bulkGrantRole}, matching the same split `directory/reconcile.ts`
 * already made between profile data and grants.
 */
export async function upsertMemberProfile(
  db: Db,
  args: {
    readonly organizationId: string;
    readonly contactJid: Jid;
    readonly displayName: string;
    readonly domainId: string | null;
  },
  log?: Logger,
): Promise<void> {
  await db
    .insert(contacts)
    .values({ jid: args.contactJid })
    .onConflictDoNothing({ target: contacts.jid });

  await db
    .insert(directoryProfiles)
    .values({
      organizationId: args.organizationId,
      contactJid: args.contactJid,
      displayName: args.displayName,
      domainId: args.domainId,
      sourceSystem: "chat",
    })
    .onConflictDoUpdate({
      target: [directoryProfiles.organizationId, directoryProfiles.contactJid],
      set: {
        displayName: args.displayName,
        domainId: args.domainId,
        sourceSystem: "chat",
        lastSyncedAt: new Date(),
      },
    });

  // Never logs `displayName` or `contactJid` — a person's real name and a
  // WhatsApp JID (a phone number) are neither safe log fields, same posture
  // `resolvePersonTargetByName` above already takes for `displayName`.
  log?.info(
    { organizationId: args.organizationId, domainId: args.domainId },
    "roles: member profile upserted",
  );
}

/**
 * A person's `directory_profiles.displayName` if one exists, else `null` —
 * never a fallback pseudonym itself, since callers differ on what "unknown"
 * should read as (a bare JID is fine for an admin who already holds the
 * capability to act on the row; `agent/untrusted.ts`'s `anonymousLabel` is
 * for anything a model might repeat back into a prompt). One batched query
 * rather than one per contact, since a listing tool calls this for however
 * many rows it has.
 */
export async function loadDisplayNames(
  db: Db,
  organizationId: string,
  contactJids: readonly Jid[],
  log?: Logger,
): Promise<ReadonlyMap<Jid, string>> {
  if (contactJids.length === 0) return new Map();
  const rows = await db
    .select({
      contactJid: directoryProfiles.contactJid,
      displayName: directoryProfiles.displayName,
    })
    .from(directoryProfiles)
    .where(
      and(
        eq(directoryProfiles.organizationId, organizationId),
        inArray(directoryProfiles.contactJid, contactJids),
      ),
    );
  const byJid = new Map<Jid, string>();
  for (const row of rows) {
    if (row.displayName) byJid.set(row.contactJid as Jid, row.displayName);
  }
  // Never logs the resolved names themselves — counts only.
  log?.debug(
    { organizationId, requested: contactJids.length, resolved: byJid.size },
    "roles: resolved display names for a batch of contacts",
  );
  return byJid;
}

/** One person's directory entry — the profile half of `tools/recall/
 * server.ts`'s `recall` tool's `about` mode, alongside `memory/repository.ts`'s
 * `getRecordForSubject` for the accumulated-facts half. `null` when this
 * organization has no profile for the contact at all. */
export async function getDirectoryProfileSummary(
  db: Db,
  organizationId: string,
  contactJid: Jid,
): Promise<{
  readonly displayName: string;
  readonly bio: string | null;
  readonly domainName: string | null;
} | null> {
  const [row] = await db
    .select({
      displayName: directoryProfiles.displayName,
      bio: directoryProfiles.bio,
      domainName: domains.name,
    })
    .from(directoryProfiles)
    .leftJoin(domains, eq(domains.id, directoryProfiles.domainId))
    .where(
      and(
        eq(directoryProfiles.organizationId, organizationId),
        eq(directoryProfiles.contactJid, contactJid),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    displayName: row.displayName ?? contactJid,
    bio: row.bio,
    domainName: row.domainName,
  };
}
