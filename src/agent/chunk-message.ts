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
 * ranking one above the other: both are real boundaries, and preferring
 * whichever sits further into the window keeps chunks full instead of
 * spending the cap on a needlessly early break. */
function findBreakPoint(text: string, maxChars: number): number {
  const window = text.slice(0, maxChars);

  const paragraphBreak = window.lastIndexOf("\n\n");
  if (paragraphBreak > 0) return paragraphBreak + 2;

  const lineBreak = window.lastIndexOf("\n");
  const sentenceBreak = lastSentenceEnd(window);
  const structuralBreak = Math.max(
    lineBreak > 0 ? lineBreak + 1 : -1,
    sentenceBreak > 0 ? sentenceBreak : -1,
  );
  if (structuralBreak > 0) return structuralBreak;

  const wordBreak = window.lastIndexOf(" ");
  if (wordBreak > 0) return wordBreak + 1;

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
