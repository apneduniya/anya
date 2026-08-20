/**
 * Inserts a batch of historical messages (from a WhatsApp text export)
 * without the "now" assumption `transport/repository.ts`'s
 * `recordInboundMessage` makes.
 *
 * That function sets `contacts.lastSeenAt`/`firstSeenAt` to the *current*
 * clock unconditionally — correct for a live inbound message, where "now" and
 * "when this was sent" are the same moment, but wrong here: backfilling six
 * months of history after the fact must never roll a contact's `lastSeenAt`
 * backwards past real, more recent live traffic, nor forward-set
 * `firstSeenAt` past an earlier historical message. `GREATEST`/`LEAST`
 * against each message's own `sentAt` (not "now") is what keeps both
 * directions correct.
 *
 * Batched rather than one row per round trip on purpose: `db/index.ts`'s
 * `connect()` deliberately caps the pool at a single connection (leader
 * election needs one stable session), so a thousand individual
 * insert-per-message transactions serialise on that one connection and each
 * pays a full network round trip to Neon — the dominant cost for a
 * thousands-of-lines import. One batched contact upsert (bounds computed
 * across the whole batch in application code) plus chunked multi-row
 * `messages` inserts turns that into a handful of round trips instead of
 * thousands, with identical dedup/bounds semantics per row.
 */
import { sql } from "drizzle-orm";
import { contacts, messages } from "../db/schema.js";
import type { Db } from "../db/index.js";
import type { Jid } from "../transport/jid.js";
import type { MessageKind } from "../transport/types.js";

export interface HistoricalMessageInput {
  readonly chatId: Jid;
  readonly senderJid: Jid;
  readonly senderName: string | null;
  readonly isGroup: boolean;
  readonly kind: MessageKind;
  readonly text: string;
  readonly sentAt: Date;
  /** Must already be unique per (chatId, sender, timestamp, text) — the
   * caller's dedup key, not generated here. */
  readonly providerMessageId: string;
}

/** Keeps each `messages` INSERT well under Postgres's parameter limit
 * (9 columns × 500 rows = 4,500, far below 65,535) while still cutting
 * thousands of round trips down to a handful. */
const MESSAGE_CHUNK_SIZE = 500;

/** Returns `providerMessageId -> messages.id` for every row this call
 * actually inserted — a row already present (redelivery, or a prior partial
 * run of this same import) is silently excluded, matching
 * `onConflictDoNothing`'s own semantics. */
export async function insertHistoricalMessagesBatch(
  db: Db,
  items: readonly HistoricalMessageInput[],
  sourceVendor: string,
): Promise<ReadonlyMap<string, string>> {
  if (items.length === 0) return new Map();

  const bounds = new Map<
    Jid,
    { pushName: string | null; first: Date; last: Date }
  >();
  for (const item of items) {
    const existing = bounds.get(item.senderJid);
    if (!existing) {
      bounds.set(item.senderJid, {
        pushName: item.senderName,
        first: item.sentAt,
        last: item.sentAt,
      });
      continue;
    }
    bounds.set(item.senderJid, {
      pushName: existing.pushName ?? item.senderName,
      first: item.sentAt < existing.first ? item.sentAt : existing.first,
      last: item.sentAt > existing.last ? item.sentAt : existing.last,
    });
  }

  await db
    .insert(contacts)
    .values(
      [...bounds.entries()].map(([jid, b]) => ({
        jid,
        pushName: b.pushName,
        firstSeenAt: b.first,
        lastSeenAt: b.last,
      })),
    )
    .onConflictDoUpdate({
      target: contacts.jid,
      set: {
        pushName: sql`coalesce(excluded.push_name, ${contacts.pushName})`,
        firstSeenAt: sql`LEAST(${contacts.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sql`GREATEST(${contacts.lastSeenAt}, excluded.last_seen_at)`,
      },
    });

  const insertedIds = new Map<string, string>();
  for (let i = 0; i < items.length; i += MESSAGE_CHUNK_SIZE) {
    const chunk = items.slice(i, i + MESSAGE_CHUNK_SIZE);
    const rows = await db
      .insert(messages)
      .values(
        chunk.map((item) => ({
          chatId: item.chatId,
          senderJid: item.senderJid,
          isGroup: item.isGroup,
          body: item.text,
          kind: item.kind,
          sentAt: item.sentAt,
          providerMessageId: item.providerMessageId,
          sourceVendor,
          rawPayload: { importedFrom: "whatsapp-export" },
        })),
      )
      .onConflictDoNothing({
        target: [messages.chatId, messages.providerMessageId],
      })
      .returning({
        id: messages.id,
        providerMessageId: messages.providerMessageId,
      });

    for (const row of rows) {
      if (row.providerMessageId) insertedIds.set(row.providerMessageId, row.id);
    }
  }
  return insertedIds;
}
