/**
 * Reads back the `chapter_groups` rows a profile seeded — the multi-group
 * replacement for a single `WHATSAPP_GROUP_JID` env var. Loaded once at boot
 * (`src/index.ts`, same moment `getOrganization` runs), never per-message:
 * a chapter's group list is small and essentially static, so there is no
 * reason to pay a DB round trip on every inbound message for it.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.js";
import { chapterGroups } from "../db/schema.js";
import { toJid } from "../transport/jid.js";
import type { Logger } from "../lib/logger.js";

/** `jsonb().$type<string[]>()` is compile-time only — see the equivalent note
 * in `organization.ts`. A stored string here would pass `.length > 0` and
 * then blow up on `.join()` inside `agent/context.ts`, aborting context
 * assembly for every message in that group. */
const audienceTiersSchema = z.array(z.string());

export interface ChapterGroup {
  readonly jid: string;
  readonly label: string;
  /** `null` = org-wide (a leadership group, the general members group);
   * non-null scopes the group to one domain (e.g. a "Web3" group) — threaded
   * into `identity/access.ts`'s `resolveAccess` the same way any other
   * domain-scoped action already is. */
  readonly domainId: string | null;
  /** Presentation-only tone context for `agent/context.ts` — never an
   * access check. See `organization-profile.ts`'s `GroupProfile` doc. */
  readonly audienceTiers: readonly string[];
}

/**
 * Returns every configured group for this organization, keyed by JID for
 * O(1) lookup on the hot path (`handle-message.ts`'s per-message gate).
 * Empty map is a normal state (no profile seeded a `groups` list yet, or an
 * organization with none configured) — the caller falls back to whatever
 * legacy single-group behaviour it already has, not an error here.
 */
export async function getChapterGroups(
  db: Db,
  organizationId: string,
  log?: Logger,
): Promise<ReadonlyMap<string, ChapterGroup>> {
  const rows = await db.query.chapterGroups.findMany({
    where: eq(chapterGroups.organizationId, organizationId),
  });

  const groups = new Map<string, ChapterGroup>();
  for (const row of rows) {
    // The map is keyed by the *normalised* JID because that is what every
    // lookup uses: `handle-message.ts` does `configuredGroups.get(message.chatId)`,
    // and `chatId` has already been through `toJid`. Keying on the raw column
    // meant a stored JID differing by nothing more than a trailing newline —
    // entirely plausible, since the intended way to get one is to paste it out
    // of a log — never matched anything, while the map stayed non-empty so the
    // "discovery mode" warning never fired either. The result was an Anya
    // permanently deaf in that group with no diagnostic at any log level.
    // DB data is external input; `src/index.ts` already applies exactly this
    // reasoning to the same column before running participant sync.
    let jid: string;
    try {
      jid = toJid(row.jid);
    } catch (err: unknown) {
      log?.error(
        { err, groupJid: row.jid, label: row.label },
        "chapter_groups row has an unusable JID — skipping this group; it will be ignored entirely until the row is fixed",
      );
      continue;
    }

    const tiers = audienceTiersSchema.safeParse(row.audienceTiers);
    if (!tiers.success) {
      log?.error(
        { groupJid: jid, label: row.label },
        "chapter_groups row has a malformed audience_tiers column — treating it as empty",
      );
    }

    groups.set(jid, {
      jid,
      label: row.label,
      domainId: row.domainId,
      audienceTiers: tiers.success ? tiers.data : [],
    });
  }
  return groups;
}
