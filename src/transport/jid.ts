/**
 * WhatsApp JID (Jabber ID) branding and normalisation.
 *
 * Lives at the `transport/` root, not inside `zaileys/`, because JID handling is a
 * fact about WhatsApp's own addressing scheme, not about any one vendor's SDK —
 * `identity/` (phase 3) and `db/` (contacts.jid) will need this too, and neither
 * should have a reason to import anything from `zaileys/`.
 */

/**
 * A WhatsApp JID, normalised to one comparable form. Branded so a plain `string`
 * (a push name, a raw config value, a chat body) can never be passed where a JID
 * is expected without going through `toJid` first — see
 * agents/conventions/typescript.md on branded IDs.
 */
export type Jid = string & { readonly __brand: "Jid" };

/**
 * WhatsApp uses several JID suffix variants for what is conceptually the same
 * address space: `@s.whatsapp.net` (a user), `@g.us` (a group), and `@lid` (the
 * newer "linked ID" scheme some clients report instead of a phone-number JID).
 * Comparing two JIDs for equality only works if both went through this first.
 */
const KNOWN_SUFFIXES = ["@s.whatsapp.net", "@g.us", "@lid"] as const;

/** Structural check only — does not imply the JID is known to `contacts`. */
export function isJid(value: string): value is Jid {
  if (value.length === 0) return false;
  return KNOWN_SUFFIXES.some((suffix) => value.endsWith(suffix));
}

/**
 * Whether a JID-shaped value is a `@lid` pseudonym rather than a real
 * phone-number JID — the one suffix in `KNOWN_SUFFIXES` worth naming on its
 * own, because callers routinely need to treat it differently (a `@lid`
 * participant on a group message this codebase has not yet been taught the
 * real phone number for).
 *
 * Added here rather than left as a private re-derivation in a consumer
 * (found in review, 2026-08-22: `transport/quote-target.ts` had its own
 * `isLidPseudonym`, checking the same `"@lid"` suffix `KNOWN_SUFFIXES`
 * already lists). Two independent copies of the same fact about WhatsApp's
 * addressing scheme would have to be kept in sync by hand if that scheme
 * ever changes; this file already centralises that knowledge for every
 * other suffix, so `@lid` belongs here too.
 *
 * Takes a bare `string`, not a branded `Jid`: the values this needs to check
 * (a `WAMessageKey.participant` straight off the wire) have not necessarily
 * been through `toJid` first, and forcing that here would just move the
 * validation call to every call site instead of removing it.
 */
export function isLidJid(value: string): boolean {
  return value.endsWith("@lid");
}

/**
 * Normalises a raw JID-shaped string into the branded `Jid` type. Throws rather
 * than returning `null` — every call site in `transport/` receives a JID from a
 * vendor payload or a config value that is expected to already be JID-shaped, so
 * a malformed one is a data-integrity bug worth failing loudly on, not a
 * business-logic case worth threading `| null` through every caller for.
 */
export function toJid(raw: string): Jid {
  const trimmed = raw.trim();
  if (!isJid(trimmed)) {
    throw new Error(`not a recognised WhatsApp JID: "${raw}"`);
  }
  return trimmed as Jid;
}
