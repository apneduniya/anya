/**
 * Loads a real, already-seeded organization's own people and groups for
 * `scripts/mock-whatsapp.ts`, as an alternative to `fixtures.ts`'s
 * fabricated "anya-mock" cast.
 *
 * Once a deployment has real data (a seeded organization, real contacts,
 * real `chapter_groups`/`group_participants`), testing against a separate
 * synthetic org risks exactly the confusion this exists to avoid — a
 * developer reading `mock:whatsapp` output can no longer tell at a glance
 * whether a name/capability/group is real or fixture-only. `mock-
 * whatsapp.ts` prefers this loader whenever a real organization is
 * configured, and only falls back to `fixtures.ts`'s fabricated cast when
 * none exists yet (a fresh deployment with nothing seeded).
 *
 * Read-only: this module never writes to `contacts`/`directory_profiles`/
 * `group_participants` — those are populated by real onboarding
 * (`tools/roles/`) and real periodic sync (`identity/sync.ts`), same as in
 * production. A group with no synced participants yet is reflected
 * honestly as empty here, not backfilled with a guess.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import {
  chapterGroups,
  contacts,
  directoryProfiles,
  groupParticipants,
} from "../../db/schema.js";
import { toJid } from "../jid.js";
import type { MockContact, MockGroup } from "./index.js";

/** Every person with a `directory_profiles` row for this organization —
 * the same roster `tools/roles/`'s `add_or_update_member` and this
 * project's own historical-import script populate. `pushName` falls back to
 * the bare JID only in the pathological case where `contacts.pushName` is
 * also unset — the REPL's own display, never anything persisted.
 *
 * Ordered by `contactJid` — without an explicit `ORDER BY`, Postgres is free
 * to return rows in a different order on different runs (or even the same
 * query re-planned), which silently reshuffled `mock-whatsapp.ts`'s `:as <n>`
 * index-to-person mapping between sessions. Found live, 2026-08-20: `:as 23`
 * selected a different person than the previous run. */
export async function loadRealContacts(
  db: Db,
  organizationId: string,
): Promise<readonly MockContact[]> {
  const rows = await db
    .select({
      jid: directoryProfiles.contactJid,
      displayName: directoryProfiles.displayName,
      pushName: contacts.pushName,
    })
    .from(directoryProfiles)
    .innerJoin(contacts, eq(contacts.jid, directoryProfiles.contactJid))
    .where(eq(directoryProfiles.organizationId, organizationId))
    .orderBy(asc(directoryProfiles.contactJid));

  return rows.map((r) => ({
    jid: toJid(r.jid),
    pushName: r.displayName ?? r.pushName ?? r.jid,
  }));
}

/** Every configured `chapter_groups` row for this organization, with its
 * *currently synced* membership (`group_participants`, `leftAt IS NULL`) —
 * the same table `identity/access.ts`'s group-scope resolution reads in
 * production. A group nobody has synced into yet comes back with an empty
 * participant list rather than a fabricated one. */
export async function loadRealGroups(
  db: Db,
  organizationId: string,
): Promise<readonly MockGroup[]> {
  const groups = await db.query.chapterGroups.findMany({
    where: eq(chapterGroups.organizationId, organizationId),
    // Same non-determinism as `loadRealContacts` above, for the same
    // `:chat <n>` index-stability reason.
    orderBy: asc(chapterGroups.jid),
  });

  const result: MockGroup[] = [];
  for (const group of groups) {
    const participants = await db
      .select({
        jid: groupParticipants.contactJid,
        isAdmin: groupParticipants.isAdmin,
      })
      .from(groupParticipants)
      .where(
        and(
          eq(groupParticipants.groupJid, group.jid),
          isNull(groupParticipants.leftAt),
        ),
      );
    result.push({
      jid: toJid(group.jid),
      name: group.label,
      participants: participants.map((p) => ({
        jid: toJid(p.jid),
        isAdmin: p.isAdmin,
      })),
    });
  }
  return result;
}
