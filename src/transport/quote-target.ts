/**
 * Turning a recorded message into something a transport can quote or react to.
 *
 * Both outbound features need the same thing — WhatsApp identifies a message by
 * a key, not an id — so this resolver is shared rather than duplicated per
 * feature. It is deliberately vendor-neutral: it yields a `QuoteTarget`, and
 * each adapter converts that into whatever its own vendor wants (for zaileys, a
 * baileys `WAMessageKey`). Importing a vendor type into the port would put the
 * whole point of `agents/conventions/vendor-adapters.md` on the wrong side of
 * the boundary.
 *
 * Every `null` return below is a message that genuinely cannot be addressed.
 * Callers must treat `null` as "send it unquoted / skip the reaction", never as
 * an error: losing a reply because its decoration could not be resolved is
 * strictly worse than an undecorated reply.
 */
import { ANYA_CONTACT_JID } from "./repository.js";
import type { Jid } from "./types.js";

/**
 * The subset of a `messages` row this resolver reads. Declared structurally
 * rather than importing the drizzle row type, so the resolver stays a pure
 * function testable from a literal.
 */
export interface QuotableRow {
  readonly chatId: Jid;
  readonly providerMessageId: string | null;
  readonly senderJid: Jid;
  readonly isGroup: boolean;
  readonly retractedAt: Date | null;
}

/**
 * A message addressable by a transport.
 *
 * `authorJid` is `null` specifically when Anya wrote it. That is not a missing
 * value — it is the one case the database cannot answer, because
 * `recordOutboundMessage` stores the synthetic `ANYA_CONTACT_JID`
 * (`"anya@s.whatsapp.net"`) rather than her real WhatsApp JID, which only the
 * live transport knows. So the adapter substitutes its own connected identity,
 * and `null` is how this port says "you are the author, use your own id".
 */
export interface QuoteTarget {
  readonly providerMessageId: string;
  readonly authorJid: Jid | null;
  readonly isGroup: boolean;
}

/** Whether a JID is a `@lid` pseudonym rather than a real phone-number JID. */
function isLidPseudonym(jid: string): boolean {
  return jid.endsWith("@lid");
}

export function resolveQuoteTarget(row: QuotableRow): QuoteTarget | null {
  // No provider id, nothing to address. Happens for real: `messages` allows a
  // null `provider_message_id` (a send whose vendor returned no key), and
  // `repository.ts` treats that as "no dedup protection" rather than a failure —
  // so these rows exist and simply cannot be quoted.
  if (row.providerMessageId === null) return null;

  // Never address a retracted message. WhatsApp has already told every client
  // it is gone; quoting it renders an empty stub, and reacting to it is worse —
  // it draws attention back to something someone deliberately withdrew.
  if (row.retractedAt !== null) return null;

  const fromMe = row.senderJid === ANYA_CONTACT_JID;

  // Outside a group there is no participant to identify: the chat has two
  // parties and `remoteJid` + `fromMe` is unambiguous.
  if (!row.isGroup) {
    return { providerMessageId: row.providerMessageId, authorJid: null, isGroup: false };
  }

  if (fromMe) {
    return { providerMessageId: row.providerMessageId, authorJid: null, isGroup: true };
  }

  // In a group the quoted author must be identified by a real phone JID. A
  // `@lid` pseudonym is not one, and passing it through would build a key that
  // is well-formed and wrong — the quote renders as an empty stub on every
  // recipient's client, which reads as a bug in Anya rather than as missing
  // data. Better to send unquoted.
  //
  // This was the common case before the Contact.phoneNumber fix landed
  // (2026-08-21): every participant in every group resolved as `@lid`. It is
  // rare now, and kept because "rare" is not "impossible" — a participant
  // WhatsApp has not yet taught this account still arrives this way.
  if (isLidPseudonym(row.senderJid)) return null;

  return {
    providerMessageId: row.providerMessageId,
    authorJid: row.senderJid,
    isGroup: true,
  };
}
