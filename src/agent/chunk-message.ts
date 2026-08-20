/**
 * Splits a reply into WhatsApp-sane message-length chunks (plan 0005 Phase
 * 8) — long tool output, a big memory recall, or several stacked
 * confirmation/note lines can genuinely exceed one readable bubble.
 *
 * **Real, verified limits, not guessed** (2026-08-14): the official
 * WhatsApp Business/Cloud API rejects a free-form text message outright
 * past 4,096 characters (a server-side validation, not a truncation); the
 * unofficial WhatsApp Web / multi-device protocol this codebase actually
 * speaks (via `zaileys`, built on Baileys) has a much larger protocol-level
 * ceiling (~65,536 characters), and `zaileys` itself does no message-length
 * chunking of its own — confirmed by reading its actual source, not
 * assumed. `MAX_CHARS_PER_CHUNK` below is deliberately set to the
 * *Cloud API's* number rather than the larger protocol ceiling: it is the
 * better proxy for "one readable WhatsApp bubble," and staying under it
 * costs nothing on this transport while keeping a reply portable to the
 * official API path this codebase might use for a different transport
 * later.
 */

/** Comfortably under the 4,096-character Cloud API ceiling — leaves room
 * for a chunk-position marker without ever risking crossing the real limit
 * on the last, marker-bearing chunk. */
export const MAX_CHARS_PER_CHUNK = 4000;

/**
 * Headroom reserved for the `"(i/n) "` marker itself, found missing in
 * review 2026-08-14: the marker used to be prepended *after* content was
 * already cut to exactly `maxChars`, so a marker-bearing chunk's real
 * length could exceed `maxChars` — contradicting this function's own
 * docstring ("each at most `maxChars`"). 12 chars comfortably covers any
 * realistic part count (`"(999/999) "` is 10) with a small buffer; this
 * codebase's only real call site (`MAX_CHARS_PER_CHUNK`'s 4000 against a
 * true 4,096 ceiling) already had headroom to spare regardless, but the
 * *function's own contract* needed to hold for any caller, not just that
 * one.
 */
const RESERVED_MARKER_CHARS = 12;

/**
 * Splits `text` into chunks, each at most `maxChars` including any part
 * marker, preferring to break at a paragraph boundary, then a sentence
 * boundary, then a plain word boundary — only cutting mid-word if a single
 * "word" (e.g. a long URL or an unbroken code blob) is itself longer than
 * the per-chunk content budget. A single chunk is returned unchanged (no
 * markers added) when the whole text already fits — the common case should
 * look exactly as it did before this existed.
 */
export function chunkMessage(
  text: string,
  maxChars: number = MAX_CHARS_PER_CHUNK,
): string[] {
  if (text.length <= maxChars) return [text];

  // Content is cut to this narrower budget throughout, not `maxChars`
  // itself, so every chunk still has room for its own marker once one is
  // prepended below.
  const contentLimit = maxChars - RESERVED_MARKER_CHARS;
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > contentLimit) {
    const cut = findBreakPoint(remaining, contentLimit);
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);

  // A part marker only when there's more than one real chunk — added after
  // the fact rather than reserved for up front, since reserving space for a
  // marker on every chunk (including ones that turn out not to need one)
  // would waste room on the common one-chunk case.
  if (chunks.length <= 1) return chunks;
  return chunks.map((chunk, i) => `(${i + 1}/${chunks.length}) ${chunk}`);
}

/** Finds the best index at or before `maxChars` to break at, preferring
 * (in order) a paragraph break, then the latest of a single line break or a
 * sentence end, then a plain whitespace run — falling back to a hard cut at
 * `maxChars` only when none of those exist in range at all (an unbroken
 * blob longer than one whole chunk).
 *
 * **A single `\n` became a candidate on 2026-08-20**, and for data integrity
 * rather than tidiness. It was never one before: the order was paragraph →
 * sentence → space, so a block whose lines carry no sentence punctuation —
 * exactly what a task list or a metrics table looks like
 * (`"lunch (rice, dal, bhindi): 450 cal | 16g prot | 650mg sod"`) — got cut
 * at the last *space*, i.e. mid-row, splitting one record across two
 * WhatsApp messages. Core rule 2 requires dates, owners, IDs and numbers
 * survive verbatim; half a row in each of two bubbles does not.
 *
 * That was mostly unreachable while bubbles were single-line, and became
 * reachable the moment `bubble-marker.ts` started producing genuinely
 * multi-line bubbles — a `[[together]]`-wrapped block, or an overflow merge
 * (which now joins with `\n`). Both are line-structured by construction, so
 * a line boundary is the right seam.
 *
 * Takes the **latest** of the line break and the sentence end rather than
 * ranking one above the other: both are real boundaries, so whichever sits
 * further into the window is the better seam.
 *
 * **But a structural break is only preferred while it isn't wasteful**
 * (added 2026-08-20, third review round — the version without this check
 * shipped a doc comment claiming it "keeps chunks full", which was simply
 * false). A single early newline could otherwise win over a much later word
 * break and burn most of the message: measured, `"Full list:\n"` followed by
 * a 7,988-character unbroken line produced a first chunk of literally
 * `"(1/4) Full list:"` — 16 characters where ~4,000 were available — and
 * turned 3 sends into 4. The old space-preferring code did not have that
 * problem; only the naive fix did.
 *
 * `MIN_STRUCTURAL_FILL` is the balance point between the two real failure
 * modes, and both matter: break too early and a message is wasted (above);
 * break at a *space* inside a data row and one record is severed across two
 * messages, which core rule 2 forbids. So a line/sentence boundary wins
 * whenever it fills at least this much of the window — which it comfortably
 * does for genuine line-structured data, where rows are short relative to
 * the 4,096-character cap and the last newline lands near the end — and a
 * word break is only consulted when the structural option would waste most
 * of the message. */
const MIN_STRUCTURAL_FILL = 0.5;

function findBreakPoint(text: string, maxChars: number): number {
  const window = text.slice(0, maxChars);
  const threshold = maxChars * MIN_STRUCTURAL_FILL;

  const paragraphBreak = window.lastIndexOf("\n\n");
  const lineBreak = window.lastIndexOf("\n");
  const sentenceBreak = lastSentenceEnd(window);
  const wordBreak = window.lastIndexOf(" ");

  // Structural seams, in one bucket: none of them ever severs a line or a
  // sentence, so the latest of them is the best structural option.
  const structural = Math.max(
    paragraphBreak > 0 ? paragraphBreak + 2 : -1,
    lineBreak > 0 ? lineBreak + 1 : -1,
    sentenceBreak > 0 ? sentenceBreak : -1,
  );
  if (structural >= threshold) return structural;

  // Structural is absent or would waste most of the message. A space is
  // allowed to win now — it only severs a line, and a line this long is
  // prose or an unbroken blob, not a data row (a row short enough to matter
  // would have put a newline near the end of the window and been taken
  // above).
  const spaced = Math.max(structural, wordBreak > 0 ? wordBreak + 1 : -1);
  if (spaced >= threshold) return spaced;

  // Everything in range is early enough that honouring it wastes over half
  // the message, and what follows is a single unbroken run with nowhere
  // better to cut. A hard cut at the cap is the least-bad option: it fills
  // the message, and severing an unbreakable blob costs nothing a reader
  // would notice — where breaking at, say, character 11 of 4,096 both
  // wastes the send *and* still severs the blob one chunk later.
  //
  // This is the branch the naive version got wrong: it returned `spaced`
  // unconditionally, which turned `"Full list:\n"` + a 7,988-character
  // unbroken line into a first message of `"(1/4) Full list:"` and one
  // extra send. Returning the cap yields 3 full sends instead.
  return maxChars;
}

function lastSentenceEnd(window: string): number {
  let best = -1;
  for (const punctuation of [". ", "! ", "? ", ".\n", "!\n", "?\n"]) {
    const idx = window.lastIndexOf(punctuation);
    if (idx > best) best = idx + punctuation.length;
  }
  return best;
}
