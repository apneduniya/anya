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
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { contacts } from "../db/schema.js";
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
}
