/**
 * Turning a recorded message into something a transport can quote or react to.
 *
 * Both outbound features need the same thing — WhatsApp identifies a message by
 * a key, not an id — so this resolver is shared rather than duplicated per
 * feature. It is deliberately vendor-neutral: it yields a `QuoteTarget`, and
 * each adapter converts that into whatever its own vendor wants (for zaileys, a
 * baileys `WAMessageKey`-shaped object). Importing a vendor type into the port
 * would put the whole point of `agents/conventions/vendor-adapters.md` on the
 * wrong side of the boundary.
 *
 * Every `null` return below is a message that genuinely cannot be addressed.
 * Callers must treat `null` as "send it unquoted / skip the reaction", never as
 * an error: losing a reply because its decoration could not be resolved is
 * strictly worse than an undecorated reply.
 *
 * REWRITTEN 2026-08-21 after two adversarial reviews found the first version
 * fundamentally broken, not merely imperfect (plan 0007 §8 has the full
 * record). Three load-bearing fixes:
 *
 * - Reads `quoteKey` (`db/schema.ts`'s doc comment on that column), not
 *   `providerMessageId`. For an inbound row, `providerMessageId` is a one-way
 *   hash — it was never a value a recipient's client could resolve, so the
 *   "best case" scenario in this feature's own plan could never have worked.
 *   `quoteKey` is the real WhatsApp key, captured once at ingestion because it
 *   cannot be recovered later.
 * - `fromMe` is a first-class field on `QuoteTarget`, not inferred from
 *   `authorJid === null` (the previous shape). That inference discarded
 *   `fromMe` for every DM regardless of author, misattributing a quote of
 *   Anya's own DM message to the peer. It is a distinct field because it
 *   answers a distinct question from "who wrote this" — baileys resolves
 *   `fromMe: true` to its own live connected identity, so `fromMe` and
 *   `participant` are set independently, not derived from each other.
 * - **A `@lid` participant must still be refused, and the first version of
 *   this rewrite got that wrong** (found in a follow-up review, 2026-08-22).
 *   It removed the previous `@lid` check on the reasoning that
 *   `quoteKey.participant` is authoritative wire data, captured at ingestion
 *   rather than re-derived from this codebase's own `contacts` resolution.
 *   That reasoning was never actually verified and turned out to be
 *   incomplete: zaileys' own lid resolution (`lidToPn`) only ever attaches a
 *   side-channel map used when *building* a normalised context — it never
 *   mutates the raw message object the participant is read from, so
 *   `quoteKey.participant` can carry the exact same unresolved `@lid` value
 *   the historical incident this codebase has already lived through produced.
 *   The check is restored below, now sharing `jid.ts`'s `isLidJid` rather
 *   than re-deriving the same fact independently (found in a follow-up
 *   review, 2026-08-22).
 */
import { isLidJid } from "./jid.js";
import { ANYA_CONTACT_JID } from "./repository.js";
import type { Jid } from "./types.js";

/**
 * The subset of a `messages` row this resolver reads. Declared structurally
 * rather than importing the drizzle row type, so the resolver stays a pure
 * function testable from a literal.
 */
export interface QuotableRow {
  readonly senderJid: Jid;
  readonly isGroup: boolean;
  readonly retractedAt: Date | null;
  /** The real key captured at ingestion — see `db/schema.ts`'s `quoteKey`
   * column doc for why this is not the same value as `providerMessageId`. */
  readonly quoteKey: { remoteJid: string; id: string; participant: string | null } | null;
  /** Hydrates the minimal quoted-message stub a real send needs (see
   * `QuoteTarget.text`'s own doc comment) — this codebase never stores a
   * reconstructable `WAMessage`, only the text that was actually said. */
  readonly body: string;
}

/**
 * A message addressable by a transport: enough to build a real WhatsApp
 * message key, plus the minimal content a send needs to attach one.
 */
export interface QuoteTarget {
  readonly remoteJid: string;
  readonly id: string;
  /** Whether Anya wrote the quoted message. First-class rather than inferred:
   * see this file's top-of-file note on why `authorJid === null` used to
   * (wrongly) stand in for it. */
  readonly fromMe: boolean;
  /** The real WhatsApp participant for a non-self group quote; `null` for a
   * DM (unneeded — two parties make the key unambiguous) or a self-quote
   * (baileys substitutes its own connected identity regardless of this
   * field, verified against `messages-send.js`'s
   * `generateWAMessageFromContent`). */
  readonly participant: string | null;
  /**
   * The quoted message's own text, hydrated into a minimal
   * `{ conversation: text }` stub at send time — not because that is what was
   * really sent, but because baileys' `reply()` needs *some* well-formed
   * message content to compute a content-type key from, and this codebase
   * stores a redacted `rawPayload`, never a reconstructable `WAMessage`. An
   * empty string (a media-only quoted message, no caption) still produces a
   * valid stub — `{ conversation: "" }` — which is a cosmetic blank preview on
   * the recipient's client, not a crash; plan 0007 scenario 18 calls this
   * acceptable degradation.
   */
  readonly text: string;
}

export function resolveQuoteTarget(row: QuotableRow): QuoteTarget | null {
  // No real key was ever captured for this row — a message kind the vendor
  // doesn't attach one to (rare; see `extractReadReceiptKey`'s own null
  // cases), or a row that predates this column. Not an error: `quoteKey` is
  // nullable specifically for this reason.
  if (row.quoteKey === null) return null;

  // Never address a retracted message. WhatsApp has already told every client
  // it is gone; quoting it renders an empty stub, and reacting to it is worse —
  // it draws attention back to something someone deliberately withdrew.
  //
  // Known gap, not fixed here (plan 0007 scenario 22): this column is only
  // ever set by Anya's own `[[retract]]`. A human's delete-for-everyone does
  // not set it, so their withdrawn message is still fully quotable. The fix
  // belongs in the inbound-delete handler, which has no signal this resolver
  // could read instead.
  if (row.retractedAt !== null) return null;

  const fromMe = row.senderJid === ANYA_CONTACT_JID;

  // Outside a group, or quoting her own message, no participant is needed:
  // a DM's two parties make `remoteJid` + `id` unambiguous on their own, and
  // baileys substitutes its own connected identity for `fromMe: true`
  // regardless of what `participant` says — passing one would be inert.
  const participant = !row.isGroup || fromMe ? null : row.quoteKey.participant;

  // A group quote of someone else's message with no usable participant is
  // refused rather than sent with one known to be wrong. Three cases collapse
  // into the same check: no participant was captured on the key at all (not
  // expected — WhatsApp includes one on every group message, but a real
  // possibility this codebase should not assume away); an empty string
  // (`!participant` catches this alongside `null` — found in review,
  // 2026-08-22: the original check was `=== null` only, and
  // `normalise.ts`'s `participant: participant ?? null` does not convert an
  // empty string to `null`, unlike that same function's `remoteJid`/`id`
  // fields, which explicitly reject one via `if (!remoteJid) return null`.
  // That asymmetry meant `""` slipped past both the null-check and the
  // `@lid` check below it, undetected because nothing had a test for it);
  // and a participant that IS present but is an unresolved `@lid`
  // pseudonym, which is authoritative wire data and still the wrong shape
  // to hand back to WhatsApp — see this file's top-of-file note on why the
  // `isLidJid` check could not simply be dropped.
  if (row.isGroup && !fromMe && (!participant || isLidJid(participant))) {
    return null;
  }

  return {
    remoteJid: row.quoteKey.remoteJid,
    id: row.quoteKey.id,
    fromMe,
    participant,
    text: row.body,
  };
}
