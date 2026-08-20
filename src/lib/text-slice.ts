/**
 * One slice of a long text, always carrying the information needed to ask
 * for the next one.
 *
 * This exists because both `tools/browser/server.ts` and
 * `tools/workspace/server.ts` cap the text they return to the model, and
 * both previously capped it into a *dead end*: the overflow was replaced
 * with a `[truncated — N more characters not shown]` note and no tool could
 * reach those N characters. The note said how much was missing but gave no
 * way to ask for it, which is what made it a trap rather than a limit — a
 * model holding the first 6,000 characters of a 19,000-character transcript,
 * with nothing telling it so, reports the fragment as the whole thing.
 *
 * The cap itself is not the problem and stays: a tool result becomes model
 * context, and pasting a 200 KB document whole would crowd out the rest of
 * the turn. What changes is that the remainder is now reachable, and that
 * every slice says so.
 *
 * Shared rather than duplicated because the two callers got the *same*
 * treatment for the same reason, and the failure the browser half fixed
 * (2026-08-20) turned out to reappear one layer down in the workspace half:
 * `save_page_text` wrote a whole page to a file and told the model nothing
 * was lost, but `read_file` then truncated that file at 8,000 characters
 * with no offset — the same silent fragment, relocated. Two copies of this
 * logic is exactly how that divergence happened.
 */

/** How the caller describes the thing being sliced, and how to continue. */
export interface SliceDescription {
  /** Cap for one slice. The caller's own, since a page and a file differ. */
  readonly maxChars: number;
  /** The noun used in the note — "page", "file". */
  readonly noun: string;
  /**
   * The sentence telling the reader how to get the next slice, given the
   * offset it starts at. A full sentence rather than a tool name, because
   * each caller has genuinely different advice to give (a page can change
   * under you between reads; a file cannot).
   */
  continueAdvice(nextOffset: number): string;
}

/**
 * Returns `text` from `fromChar` on, capped at `maxChars`, with a note
 * stating the true total and either how to continue or that this is the end.
 *
 * Offsets are half-open — a slice reported as `characters 0-6000` covers
 * indices 0 through 5,999, so passing 6000 as the next `fromChar` continues
 * exactly where it stopped, with no gap and no overlap.
 *
 * A `fromChar` past the end clamps to the end rather than erroring: it
 * yields an empty slice that reports itself as the end, which terminates a
 * paging loop instead of failing it.
 *
 * Text that fits in one slice from the start comes back completely bare —
 * no note at all — because there is nothing to say about it and a note on
 * every short read would be noise on the common case.
 */
export function sliceWithContinuation(
  text: string,
  fromChar: number,
  description: SliceDescription,
): string {
  const { maxChars, noun } = description;
  const total = text.length;
  const start = Math.min(Math.max(fromChar, 0), total);
  const slice = text.slice(start, start + maxChars);
  const end = start + slice.length;
  if (total <= maxChars && start === 0) return text;
  const note =
    end < total
      ? `[showing characters ${start}-${end} of ${total}. ${total - end} left — ${description.continueAdvice(end)}]`
      : `[showing characters ${start}-${end} of ${total} — this is the end of the ${noun}.]`;
  return `${slice}\n\n${note}`;
}
