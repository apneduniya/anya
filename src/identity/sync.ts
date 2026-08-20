/**
 * Group participant sync — the second half of `identity/`'s stated job
 * (docs/architecture.md §3: "sender JID → role; group participant sync").
 *
 * Not called per-message: a message arriving *from* the group is itself
 * proof of membership, so this exists only to learn admin status, which no
 * per-message event carries (`src/transport/types.ts`'s
 * `getGroupParticipants` doc comment). The composition root schedules this
 * on an interval.
 *
 * Under the old flat-role model this also auto-promoted `member` →
 * `organiser` for current WhatsApp admins. That is deliberately **removed**
 * under ADR 0008: with fully custom tier names, there is no fixed tier this
 * function could safely grant — WhatsApp admin status doesn't even map onto
 * a domain, which most of an organization's tiers now are scoped to. A
 * WhatsApp group admin flag is a platform fact worth recording, not a
 * reliable proxy for "should hold organization tier X." Turning `waAdmin`
 * into an actual `role_grants` row is now always a deliberate, human
 * decision — that's exactly what `role_grants.grantedBy`/`reason` exist to
 * record, not something this sync should do on its own.
 */
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { contacts, groupParticipants } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import type { Jid, WhatsAppTransport } from "../transport/types.js";

/**
 * Unconditionally upserts every participant's `waAdmin` flag and
 * `lastSeenAt`. Never touches anything grant-related — this function alone
 * can never change anyone's capabilities, which is what makes it safe to run
 * on a schedule without a human reviewing each pass.
 */
export async function syncGroupParticipants(
  transport: WhatsAppTransport,
  db: Db,
  clock: Clock,
  groupJid: Jid,
  log?: Logger,
): Promise<void> {
  const participants = await transport.getGroupParticipants(groupJid);
  // An empty list is ambiguous — it reads the same whether the group really
  // emptied or the fetch degraded — so it is treated as "no information this
  // pass" and nothing is marked as departed. Marking everyone gone on a bad
  // read would revoke an entire group's scope access in one sweep.
  if (participants.length === 0) {
    log?.debug(
      { groupJid },
      "identity: group participant fetch returned an empty list — treating as a degraded read, marking nobody departed",
    );
    return;
  }

  const now = clock();

  const departedCount = await db.transaction(async (tx) => {
    await tx
      .insert(contacts)
      .values(
        participants.map((p) => ({
          jid: p.jid,
          waAdmin: p.isAdmin,
          lastSeenAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: contacts.jid,
        set: {
          waAdmin: sql`excluded.wa_admin`,
          lastSeenAt: sql`excluded.last_seen_at`,
        },
      });

    // `contacts` must land first: `group_participants.contactJid` is a FK to
    // it, and a participant Anya has never seen in a message has no row yet.
    await tx
      .insert(groupParticipants)
      .values(
        participants.map((p) => ({
          groupJid,
          contactJid: p.jid,
          isAdmin: p.isAdmin,
          lastSeenAt: now,
          leftAt: null,
        })),
      )
      .onConflictDoUpdate({
        target: [groupParticipants.groupJid, groupParticipants.contactJid],
        set: {
          isAdmin: sql`excluded.is_admin`,
          lastSeenAt: sql`excluded.last_seen_at`,
          // Rejoining clears the tombstone rather than creating a second row,
          // so `firstSeenAt` keeps meaning "first ever seen in this group".
          leftAt: sql`NULL`,
        },
      });

    // Level-triggered, exactly like `directory/plan.ts` (AGENTS.md rule 10):
    // the fetched list is the desired state, so anyone still marked present
    // who is absent from it has left. Set-difference in SQL rather than a
    // read-then-diff in TypeScript, so a concurrent pass cannot resurrect a
    // departure between the read and the write.
    const departed = await tx
      .update(groupParticipants)
      .set({ leftAt: now })
      .where(
        and(
          eq(groupParticipants.groupJid, groupJid),
          isNull(groupParticipants.leftAt),
          notInArray(
            groupParticipants.contactJid,
            participants.map((p) => p.jid),
          ),
        ),
      )
      .returning({ id: groupParticipants.id });
    return departed.length;
  });

  log?.info(
    {
      groupJid,
      participantsSeen: participants.length,
      markedDeparted: departedCount,
    },
    "identity: group participant sync completed",
  );
}

/**
 * Every group a contact is **currently** in — the membership half of
 * `scope/visible.ts`'s `Asker`, and the reason `group_participants` exists
 * (plan 0001, finding D9).
 *
 * Read fresh per turn rather than cached on the contact: scenario S6 requires
 * that leaving a group removes access to what was said in it, and a cached
 * membership set is exactly how "left last week, still reading" happens.
 *
 * An empty set is a normal answer — a DM-only contact belongs to no group —
 * and callers must treat it as "no group scopes are visible", never as an
 * error or a reason to fall back to something more permissive.
 */
export async function loadGroupMemberships(
  db: Db,
  contactJid: Jid,
  log?: Logger,
): Promise<ReadonlySet<Jid>> {
  const rows = await db
    .select({ groupJid: groupParticipants.groupJid })
    .from(groupParticipants)
    .where(
      and(
        eq(groupParticipants.contactJid, contactJid),
        isNull(groupParticipants.leftAt),
      ),
    );
  const memberships = new Set(rows.map((r) => r.groupJid as Jid));
  log?.debug(
    { contactJid, groupCount: memberships.size },
    "identity: loaded current group memberships",
  );
  return memberships;
}
