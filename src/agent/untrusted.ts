/**
 * Helpers for putting text nobody in this codebase wrote into a prompt.
 *
 * AGENTS.md rule 8 requires untrusted content to be injected "as a delimited,
 * untrusted data block". Until now that was half true: the blocks in
 * `context.ts` and `history.ts` each *opened* with a `[...]` label, but none
 * of them closed, and every value inside was interpolated raw. Two things
 * followed from that.
 *
 * A block that never closes has no boundary except the next block's opening
 * label, so any quoted text containing its own `[...]` line reads exactly
 * like the start of a new, differently-trusted section. WhatsApp push names
 * are the sharpest version of this: a member sets their own display name from
 * their own phone, it is stored on `contacts` and replayed into the history
 * block on every later turn, and it affects *everyone's* prompts in that chat
 * rather than only the messages that person sends.
 *
 * The other half of the fix isn't here — it is in the character file's
 * `system` field, which now states that bracketed blocks are data. Escaping
 * without that instruction only makes forgery harder; the instruction without
 * escaping is trivially bypassed. Both are needed.
 */
import { createHash } from "node:crypto";

/** Closes every quoted-context block. Having one at all is the point: it
 * gives the model an unambiguous end, so text inside a block cannot imply
 * that the block already finished. */
export const END_OF_QUOTED_CONTEXT = "[End of quoted context]";

/**
 * Neutralises the two characters that delimit a context block, so quoted text
 * cannot forge one. Parentheses rather than a stripped character or an escape
 * sequence: the text still reads naturally to the model (`(link)` instead of
 * `[link]`), which matters because most bracketed text in a real chat is
 * innocent and should stay legible.
 */
export function quoted(value: string): string {
  return value.replaceAll("[", "(").replaceAll("]", ")");
}

/**
 * A stable, non-identifying stand-in for someone whose display name we don't
 * have.
 *
 * The obvious fallback — show the JID — is not available here: a WhatsApp JID
 * *is* the person's phone number, so falling back to it puts a community
 * member's phone number into a model prompt, which AGENTS.md forbids outright
 * ("do not put community members' personal data into artifacts"). It is also
 * useless to the model, which cannot do anything with a phone number it
 * couldn't do with a label.
 *
 * Derived from the JID by hash so the same person reads as the same
 * participant across turns and across restarts — the model can follow a
 * conversation between "Member a3f19c" and a named person without ever being
 * told who that is.
 */
export function anonymousLabel(jid: string): string {
  const digest = createHash("sha256").update(jid).digest("hex").slice(0, 6);
  return `Member ${digest}`;
}
