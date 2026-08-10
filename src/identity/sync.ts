/**
 * Group participant sync — the second half of `identity/`'s stated job
 * (docs/architecture.md §3: "sender JID → role; group participant sync").
 *
 * Not called per-message: a message arriving *from* the group is itself
 * proof of membership, so this exists only to learn admin status, which no
 * per-message event carries (`src/transport/types.ts`'s
 * `getGroupParticipants` doc comment). The composition root schedules this
 * on an interval.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { contacts } from "../db/schema.js";
import type { Clock } from "../lib/time.js";
import type { Jid, WhatsAppTransport } from "../transport/types.js";

/**
 * Two-step, deliberately never combined into one statement:
 *
 * 1. Unconditionally upsert every participant's `waAdmin` flag and
 *    `lastSeenAt`. Never touches `role` here — this step alone can never
 *    change anyone's privileges, which is what makes it safe to run on a
 *    schedule without a human reviewing each pass.
 * 2. Separately, promote `member` → `organiser` for exactly the JIDs that are
 *    *currently* WhatsApp admins. Never demotes, and never touches anyone
 *    already `core`/`organiser` — a role set there for a reason unrelated to
 *    WhatsApp admin status (e.g. manually granted `core`) must not be
 *    silently overwritten by a sync pass. `contacts.role` is authoritative
 *    once above the default (src/db/schema.ts's header comment) — this is
 *    the one place that's allowed to raise it, and only upward.
 */
export async function syncGroupParticipants(
  transport: WhatsAppTransport,
  db: Db,
  clock: Clock,
  groupJid: Jid,
): Promise<void> {
  const participants = await transport.getGroupParticipants(groupJid);
  if (participants.length === 0) return;

  const now = clock();

  await db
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

  const adminJids = participants.filter((p) => p.isAdmin).map((p) => p.jid);
  if (adminJids.length > 0) {
    await db
      .update(contacts)
      .set({ role: "organiser" })
      .where(
        and(inArray(contacts.jid, adminJids), eq(contacts.role, "member")),
      );
  }
}
