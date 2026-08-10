/**
 * Persistence for inbound messages. Lives at the `transport/` root, not inside
 * `zaileys/`, so a future `baileys`-direct adapter (ADR 0002's named fallback)
 * reuses this exact path rather than duplicating it — this file knows nothing
 * about zaileys.
 *
 * `db` and `clock` are parameters, not imports (agents/conventions/typescript.md:
 * "dependencies are parameters, not imports"), which is what makes this testable
 * with a fixed clock and a disposable test database, no vendor and no live
 * process involved.
 */
import { contacts, messages } from "../db/schema.js";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { InboundMessage } from "./types.js";

/**
 * Strips text-bearing keys from a raw vendor payload before it is archived, so
 * `messages.rawPayload` preserves audit value (flags, ids, device info,
 * timestamps) without ever duplicating message content — the concrete
 * implementation of the metadata-only retention decision recorded in
 * src/db/schema.ts's header comment on `messages`.
 *
 * Deliberately generic rather than a fixed key list per message kind: strips any
 * top-level `text` or `body` key if present, which covers every kind
 * `normalise.ts` currently produces. Returns `null` for anything that isn't a
 * plain object, so a malformed raw payload degrades to "nothing archived" rather
 * than throwing during persistence.
 */
export function sanitiseRawPayload(
  raw: unknown,
): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const { text: _text, body: _body, ...rest } = raw as Record<string, unknown>;
  return rest;
}

/**
 * Persists one inbound message: upserts the sender's contact row, then inserts
 * the message, both in one transaction so a crash between the two leaves
 * neither half (the FK from `messages.senderJid` to `contacts.jid` would reject
 * an insert for an unseen sender otherwise).
 *
 * Idempotent against redelivery: `ON CONFLICT (chat_id, provider_message_id) DO
 * NOTHING` makes a repeated call for the same message a no-op, not a duplicate
 * row — this is what an offline-queue redelivery after a reconnect relies on.
 *
 * The contact upsert touches ONLY `pushName` and `lastSeenAt` — never `role` or
 * `waAdmin`. Those belong to `identity/` (phase 3); a naive "update everything"
 * upsert would silently reset a promoted core/organiser role back to the
 * `"member"` default on every single message once identity/ exists.
 */
export async function recordInboundMessage(
  db: Db,
  clock: Clock,
  message: InboundMessage,
  sourceVendor: string,
): Promise<void> {
  const now = clock();

  await db.transaction(async (tx) => {
    await tx
      .insert(contacts)
      .values({
        jid: message.senderJid,
        pushName: message.senderName,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: contacts.jid,
        set: { pushName: message.senderName, lastSeenAt: now },
      });

    await tx
      .insert(messages)
      .values({
        chatId: message.chatId,
        senderJid: message.senderJid,
        isGroup: message.isGroup,
        body: message.text ?? "",
        kind: message.kind,
        sentAt: message.sentAt,
        providerMessageId: message.id,
        sourceVendor,
        rawPayload: sanitiseRawPayload(message.raw),
      })
      .onConflictDoNothing({
        target: [messages.chatId, messages.providerMessageId],
      });
  });
}
