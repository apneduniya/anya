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
