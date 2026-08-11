/**
 * Reads back the `chapter_groups` rows a profile seeded — the multi-group
 * replacement for a single `WHATSAPP_GROUP_JID` env var. Loaded once at boot
 * (`src/index.ts`, same moment `getOrganization` runs), never per-message:
 * a chapter's group list is small and essentially static, so there is no
 * reason to pay a DB round trip on every inbound message for it.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { chapterGroups } from "../db/schema.js";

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
): Promise<ReadonlyMap<string, ChapterGroup>> {
  const rows = await db.query.chapterGroups.findMany({
    where: eq(chapterGroups.organizationId, organizationId),
  });
  return new Map(
    rows.map((row) => [
      row.jid,
      {
        jid: row.jid,
        label: row.label,
        domainId: row.domainId,
        audienceTiers: row.audienceTiers,
      },
    ]),
  );
}
