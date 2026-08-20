/**
 * Bubble splitting: Anya's reply text is broken into an ordered list of
 * pieces ("bubbles"), each of which `handle-message.ts` sends as its own
 * WhatsApp message — the way a person keeps typing after hitting send,
 * instead of cramming several separate thoughts into one long paragraph.
 * `chunk-message.ts`'s existing length-based safety net still runs on each
 * bubble individually, in case any one piece is itself over one WhatsApp
 * message's worth.
 *
 * **Flipped from opt-in to opt-out, 2026-08-19, on real research rather than
 * a guess.** The original version required the model to actively decide to
 * fragment a reply by inserting a `[[break]]` marker between thoughts — an
 * *opt-in* to splitting, matching the `[[sticker:mood]]`/`[[retract]]`
 * markers (ADR 0012) it was modelled on. That measured as unreliable in
 * practice (see this file's own prior doc comment history, preserved below
 * in git blame) — the model has to actively notice a judgment call and
 * remember to act on it every single time, and a real user report ("she
 * doesn't chat like a person, doesn't know when to bubble") plus a proper
 * research pass confirmed the design itself was suspect, not just the
 * wording of the instruction:
 *
 * - Poke's own leaked prompt guidelines
 *   (`raw.githubusercontent.com/EliFuzz/awesome-system-prompts/main/leaks/poke/2025-09-15_prompt_guidelines.md`,
 *   fetched directly, paraphrased here since the source is someone else's
 *   proprietary prompt) run the opposite direction: its output is split by
 *   **newline by default**, and the model marks the rare *exception* (a
 *   list, an email — content that must stay together) rather than the rare
 *   case it wants to split. An opt-out default only ever asks the model to
 *   notice the less common case; an opt-in default asks it to actively
 *   remember to act on the more common one, which is a strictly harder ask
 *   of the same model on every single turn.
 * - Naomi Baron, "Discourse Structures in Instant Messaging: The Case of
 *   Utterance Breaks" (2010) — real IM transcripts: 74.6% of genuine
 *   utterance-breaks (one thought split across bubbles) land at a
 *   conjunction/independent-clause boundary. Humans default to splitting;
 *   they don't reach for a special marker to do it.
 * - Fox Tree, Mayer & Betts, "Grounding in Instant Messaging" (2011) — more
 *   fluent IM users produce *more frequent, shorter* turns, tested and
 *   confirmed against Clark & Brennan's grounding theory. Erring toward
 *   splitting, not away from it, is the studied signature of sounding
 *   fluent rather than stilted.
 *
 * `[[break]]` is still recognized (normalized to a newline boundary below)
 * so nothing already shipped relying on it breaks, but it's no longer what
 * the model is instructed to reach for — `buildBubbleInstruction()` now
 * tells it to simply write separate thoughts on separate lines. The new
 * `[[together]]...[[/together]]` wrapper is the escape hatch for the rare
 * case something must **not** be split (matching Poke's own list/email
 * exception) — WhatsApp markup already discourages real bulleted lists in
 * chat replies (`style.all`), so this began as an expected-rare escape
 * hatch — no longer true as of 2026-08-20: `style.chat` now actively tells
 * the model to wrap any real data payload in it, so this is a routine path
 * and its whitespace/alignment fidelity matters (see
 * `RESIDUAL_TOGETHER_SEAM` for a regression that broke exactly that). A verbatim multi-line block
 * (an address, a quoted block) still needs the model to actually reach for
 * this wrapper — see `buildBubbleInstruction()`'s own doc comment for the
 * honest limits of that as a soft, prompted instruction rather than a hard
 * guarantee.
 *
 * `MAX_BUBBLES_PER_TURN` is still a hard backstop, not a suggestion — same
 * "never fully trust the model's own judgment on quantity, always backstop
 * mechanically" posture `expression-cooldown.ts`'s `enforceExpressionBudget`
 * takes for stickers/emoji density. Excess trailing pieces are still merged
 * back into the last allowed bubble, never dropped.
 *
 * **Correctness pass, same day, code review (PR #28):** the first version
 * of this file used a literal NUL byte as the placeholder delimiter and a
 * single backtracking `[\s\S]*?` regex to find `[[together]]` spans — three
 * real, confirmed bugs: (1) a NUL byte in a source file makes git/GitHub
 * treat the whole file as binary, hiding the diff from every normal review
 * path; (2) the placeholder-restore step was anchored to the *entire*
 * trimmed split-piece, so a together-span sharing a line with any other
 * text failed to restore and leaked the raw placeholder (NUL bytes
 * included) straight into a real sent WhatsApp message, which then failed
 * to even record in `messages.body` (a plain Postgres `text` column rejects
 * embedded NULs) — silently missing from Anya's own history despite having
 * been sent; (3) many consecutive unclosed `[[together]]` opens caused
 * quadratic backtracking in the lazy regex, measured at ~3.3s of
 * synchronous, single-threaded blocking for a 32,000-repetition input.
 * Fixed by (1) an all-ASCII placeholder with no control characters, (2) a
 * global, non-anchored restore within each split piece, and (3) a manual
 * linear scan (`protectTogetherSpans`, plain `indexOf`, no backtracking)
 * instead of a single unbounded regex.
 */

const TOGETHER_OPEN = "[[together]]";
const TOGETHER_CLOSE = "[[/together]]";
const LEGACY_BREAK_PATTERN = /\[\[break\]\]/gi;
const PLACEHOLDER = (i: number) => `@@BUBBLE_TOGETHER_${i}@@`;
const PLACEHOLDER_PATTERN = /@@BUBBLE_TOGETHER_(\d+)@@/g;
/**
 * Any `[[together]]`/`[[/together]]` token still present after protection —
 * i.e. one that was malformed (unclosed) or nested, so `protectTogetherSpans`
 * deliberately left it literal rather than guess at its intent.
 *
 * Stripped before a bubble is ever returned (fixed 2026-08-20, code review).
 * Leaving them literal was a real marker leak into a sent WhatsApp message,
 * which this codebase treats as never acceptable for *any* `[[...]]` marker —
 * `"hi [[together]]a\nb"` used to send a bubble containing the literal text
 * `hi [[together]]a`. The previous `[[break]]`-only design could not leak
 * this way (one global regex removed every occurrence, well-formed or not);
 * the switch to a paired open/close marker introduced the possibility and
 * nothing removed the residue. A test even pinned the leak as intended
 * behaviour — corrected in the same pass.
 */

/**
 * A residual marker plus **only the horizontal whitespace immediately
 * touching it**, so removing the marker closes its own seam and nothing
 * else. Collapses to a single space when there was whitespace on either
 * side (`"typed [[together]] in chat"` → `"typed in chat"`) and to nothing
 * when there wasn't (`"a[[together]]b"` → `"ab"`), which is what a reader
 * would have seen if the marker had never been written.
 *
 * **This replaced a global `[ \t]{2,}` collapse, which was a real
 * data-integrity regression** (found in the third review round of this
 * code, fixed 2026-08-20). That version ran on *every* restored piece
 * regardless of whether anything had been stripped from it, so it rewrote
 * whitespace it had no business touching — and it landed hardest on exactly
 * the payload the persona now tells the model to protect. Reproduced:
 * `"*Venue*     | Aditya  | 2026-09-01 | open"` inside a `[[together]]`
 * block came back single-spaced, column alignment gone, with no marker
 * anywhere in the input; a wrapped code block lost its four-space indent to
 * one. That breaks core rule 2 (values survive verbatim) and directly
 * contradicts `buildBubbleInstruction()`'s own promise never to "reword or
 * re-line anything inside that wrapper". Tidying a seam never needed to be
 * a licence to reflow the whole bubble.
 */
const RESIDUAL_TOGETHER_SEAM = /([ \t]*)\[\[\/?together\]\]([ \t]*)/gi;

/** Same seam treatment for a legacy `[[break]]` removed from *inside* a
 * protected span, where it is stripped rather than honoured as a boundary
 * (the span is explicitly one message). Without this the strip left a
 * three-space scar — `"keep [[break]] together"` → `"keep   together"` —
 * which the old global collapse used to hide. */
const LEGACY_BREAK_SEAM = /([ \t]*)\[\[break\]\]([ \t]*)/gi;

/** Shared replacer for both seam patterns: one space if the marker sat
 * between whitespace, nothing if it was flush against the text. */
function closeSeam(_match: string, before: string, after: string): string {
  return before.length > 0 || after.length > 0 ? " " : "";
}

/**
 * Case-insensitive `indexOf` that returns an offset into the **original**
 * string.
 *
 * Deliberately not `text.toLowerCase().indexOf(needle)`: JS `toLowerCase()`
 * is *not* length-preserving (`"İ".length === 1`, but
 * `"İ".toLowerCase().length === 2`), so an offset found in a lowered copy
 * does not map back onto the original. Applying one to `text.slice()`
 * desynchronises every subsequent slice.
 *
 * That was a real, reproduced content-corruption bug, not a theoretical one
 * (found in code review, fixed 2026-08-20). With one `İ` before a marker,
 * `"İstanbul [[together]]221B Baker St\nLondon[[/together]] done"` came back
 * as `"İstanbul [21B Baker St\nLondon[done"` — a digit silently deleted from
 * a street address, a literal `[` leaked into the message, and the trailing
 * space eaten. With two, the content was destroyed outright and a literal
 * `[[` was sent. Any non-Latin script Anya might legitimately quote can
 * contain such a character.
 *
 * Both markers are pure ASCII, so comparing equal-length slices is correct:
 * a character whose lowercase is longer simply never matches, which is the
 * right answer.
 */
function indexOfCaseInsensitive(
  text: string,
  needle: string,
  from: number,
): number {
  const lowerNeedle = needle.toLowerCase();
  for (let i = from; i + needle.length <= text.length; i += 1) {
    if (text.slice(i, i + needle.length).toLowerCase() === lowerNeedle) {
      return i;
    }
  }
  return -1;
}

/**
 * **4, and deliberately re-decided at 4 on 2026-08-20 rather than lowered.**
 *
 * The original justification here was OpenClaw's conversational-design
 * guidance ("avoid more than 3 messages in a row") plus one bubble of
 * headroom — which read as an arbitrary `+1`, and was worth revisiting once
 * the opt-out newline split made this cap something a turn reaches routinely
 * instead of almost never. It was revisited, and the answer is still 4, for
 * a better reason than headroom:
 *
 * **Poke — the product this codebase's texting cadence is explicitly modelled
 * on — uses 4 itself.** Counted directly from four real Poke conversations:
 * 4, 4, 3, 4 bubbles per turn (avg 3.75, hitting 4 in three of the four).
 * The "avoid more than 3" line is guidance from a *different* product;
 * measured behaviour from the actual reference beats it, and capping at 3
 * would make Anya measurably less like the thing she is meant to resemble.
 *
 * The second reason matters more, and is easy to get backwards: this is a
 * **merge** threshold, not a send budget. Excess pieces are folded into the
 * last bubble, never dropped (see `extractBubbleMarkers`), so lowering it to
 * 3 does not make a long reply tidier — it makes the final bubble carry
 * three thoughts instead of one, which is exactly the wall-of-text the split
 * exists to avoid. The trade is one fewer send for a worse-reading last
 * message.
 *
 * Send volume was the real question behind the review, and it is a fair one
 * on an unofficial-protocol connection — but 4 vs 3 is a single message, and
 * `computeBubbleDelayMs`'s pacing plus the typing indicator do far more for
 * looking human than the exact count. No hard figures on WhatsApp's own
 * limits for this transport were available, so none are asserted here.
 */
export const MAX_BUBBLES_PER_TURN = 4;

/**
 * Finds every well-formed `[[together]]...[[/together]]` span via a single
 * forward linear scan (plain `indexOf`, never a backtracking regex — see
 * this file's own header comment for the incident that made that necessary)
 * and replaces each with an all-ASCII placeholder token. An unclosed
 * `[[together]]` (no matching `[[/together]]` anywhere after it) is left as
 * literal text from that point on, matching how every other malformed
 * marker in this codebase already degrades — never silently swallowing text
 * it can't safely protect.
 *
 * Any legacy `[[break]]` marker *inside* a protected span is stripped (to a
 * space) before the content is stored — otherwise it would sit untouched in
 * `pieces` and reappear as literal `[[break]]` text once restored, since the
 * newline-normalization pass below only ever sees the placeholder, never the
 * real content underneath it.
 *
 * Case-insensitive, matching `[[break]]`'s own existing behaviour — the
 * model's casing of its own markers has never been a contract here.
 */
function protectTogetherSpans(text: string): {
  readonly working: string;
  readonly pieces: readonly string[];
} {
  const pieces: string[] = [];
  let working = "";
  let cursor = 0;

  while (cursor < text.length) {
    const openIndex = indexOfCaseInsensitive(text, TOGETHER_OPEN, cursor);
    if (openIndex === -1) {
      working += text.slice(cursor);
      break;
    }
    const closeIndex = indexOfCaseInsensitive(
      text,
      TOGETHER_CLOSE,
      openIndex + TOGETHER_OPEN.length,
    );
    if (closeIndex === -1) {
      // Unclosed — nothing safe to protect from here on; leave it literal.
      working += text.slice(cursor);
      break;
    }

    working += text.slice(cursor, openIndex);
    const inner = text
      .slice(openIndex + TOGETHER_OPEN.length, closeIndex)
      .replace(LEGACY_BREAK_SEAM, closeSeam)
      .trim();
    const index = pieces.push(inner) - 1;
    working += PLACEHOLDER(index);
    cursor = closeIndex + TOGETHER_CLOSE.length;
  }

  return { working, pieces };
}

/**
 * Splits `rawText` into bubbles, newline-by-default:
 *
 * 1. Any `[[together]]...[[/together]]` span is protected first (see
 *    `protectTogetherSpans`) — the one thing that overrides the default
 *    split, and the only content allowed to carry its own internal newlines
 *    through to a single output bubble.
 * 2. Any legacy `[[break]]` marker in what's left is normalized to a
 *    newline boundary, so text written under the old convention still
 *    splits exactly where it used to.
 * 3. The result is split on one-or-more consecutive newlines (a single
 *    line break and a blank-line paragraph break are both a boundary).
 * 4. Every protected placeholder is restored **inline** — a global replace
 *    within each piece, not an anchor against the whole piece — since a
 *    together-span sharing a line with other prose is the common case, not
 *    an edge case. Everything is then trimmed, and empty pieces are
 *    dropped.
 *
 * Never returns fewer than one entry: a reply with no newline and no marker
 * at all degrades to `[rawText.trim()]` — the same "behaves like a single
 * message" invariant every caller depends on. The one genuinely degenerate
 * case — the text is nothing but marker(s)/newlines/whitespace, so nothing
 * survives — falls back to the marker-stripped, trimmed whole text as a
 * single bubble (which is simply `""` if the model said nothing at all)
 * rather than an empty array.
 */
export function extractBubbleMarkers(rawText: string): readonly string[] {
  // Strip anything already shaped like this function's own internal
  // placeholder BEFORE protecting spans (fixed 2026-08-20, code review).
  // The placeholder is an implementation detail injected into the middle of
  // the model's text, and `restore` replaces every occurrence globally — so
  // text that *arrives* containing one collides with it. Both outcomes were
  // reproduced and both are content corruption, not cosmetic:
  // `"weird @@BUBBLE_TOGETHER_0@@ text"` silently lost the token (there was
  // no piece 0, so `?? ""` deleted it), and
  // `"@@BUBBLE_TOGETHER_0@@ and [[together]]SECRET[[/together]]"` came back
  // as `"SECRET and SECRET"` — real content duplicated into a position it
  // was never written in. Reachable without any model misbehaviour: Anya
  // quoting a group member verbatim, or an archive-search result.
  //
  // Dropping the colliding token is the deliberate choice over escaping it:
  // it is vanishingly rare, it is meaningless to a human either way, and
  // silently deleting a stray token nobody meant is strictly better than
  // relocating real content somewhere it does not belong.
  // Looped to a fixpoint, not a single `.replace()` — `String.replace` never
  // rescans its own output, so one pass could *re-form* a valid placeholder
  // out of the debris either side of the one it just removed, and the
  // original duplication bug survived untouched. Found in review of the very
  // commit that added this sanitization (2026-08-20), and confirmed against
  // the real function: with a single pass,
  // `"@@BUBB@@BUBBLE_TOGETHER_9@@LE_TOGETHER_0@@ [[together]]SECRET[[/together]]"`
  // still returned `["SECRET SECRET"]` — exactly the "real content copied
  // into a position it was never written in" outcome the fix claimed to
  // close. The first regression test for it passed only because it used a
  // non-adjacent shape that a single pass happens to handle.
  //
  // Terminates: every iteration strictly shortens the string (each removal
  // deletes at least the placeholder's own characters), so the loop is
  // bounded by input length.
  let sanitized = rawText;
  for (;;) {
    const next = sanitized.replace(PLACEHOLDER_PATTERN, "");
    if (next === sanitized) break;
    sanitized = next;
  }
  const { working: withPlaceholders, pieces: protectedPieces } =
    protectTogetherSpans(sanitized);
  const normalized = withPlaceholders.replace(LEGACY_BREAK_PATTERN, "\n");

  function restore(piece: string): string {
    const stripped = piece
      .replace(PLACEHOLDER_PATTERN, (_match, indexStr: string) => {
        return protectedPieces[Number(indexStr)] ?? "";
      })
      // Anything malformed or nested that protection left literal — see
      // `RESIDUAL_TOGETHER_SEAM`.
      //
      // **This strips the token everywhere, including out of content that
      // was already restored from inside a protected span.** An earlier
      // version of this comment claimed the opposite ("applied after
      // restore, so a marker legitimately inside a protected span is not
      // touched") — that was simply false, since the call is chained onto
      // the restored string, and it was corrected in review the same day
      // (2026-08-20) before it could mislead anyone. Verified: the literal
      // text `"someone typed [[together]] in chat"` comes back as
      // `"someone typed in chat"`.
      //
      // Deleting that is the deliberate trade, not an oversight. The
      // codebase's "no `[[...]]` marker ever reaches a sent message"
      // invariant is absolute, and the alternative — leaking the token so a
      // human can see it — is the strictly worse failure. What is genuinely
      // lost is narrow: someone (or Anya, quoting them) writing a marker's
      // literal text as ordinary prose, which is rare and which no reader
      // would miss. `RESIDUAL_TOGETHER_SEAM` closes the gap the removal
      // leaves — and *only* that gap; see its own doc comment for the
      // global-collapse regression this replaced.
      .replace(RESIDUAL_TOGETHER_SEAM, closeSeam);
    return stripped;
  }

  const pieces = normalized
    .split(/\n+/)
    .map((piece) => restore(piece).trim())
    .filter((piece) => piece.length > 0);

  if (pieces.length === 0) {
    const fallback = restore(
      withPlaceholders.replace(LEGACY_BREAK_PATTERN, ""),
    ).trim();
    return [fallback];
  }
  if (pieces.length <= MAX_BUBBLES_PER_TURN) return pieces;

  // Excess merges with a NEWLINE, not a space (changed 2026-08-20, code
  // review). Merging is no longer the rare case it was under the opt-in
  // `[[break]]` design — now that every newline is a bubble boundary, any
  // reply with more than `MAX_BUBBLES_PER_TURN` lines hits this path, and a
  // space-join silently reflows structured content into one run-together
  // line: a six-line task list became `"4 5 6 7"` in its final bubble.
  // Core rule 2 requires dates, owners, IDs and numbers survive verbatim,
  // and line structure is part of that for anything list-shaped. `\n`
  // preserves it while still respecting the cap, since the cap is about how
  // many *messages* are sent, not how many lines they contain.
  const kept = pieces.slice(0, MAX_BUBBLES_PER_TURN - 1);
  const overflow = pieces.slice(MAX_BUBBLES_PER_TURN - 1).join("\n");
  return [...kept, overflow];
}

/**
 * What Anya is told about the convention.
 *
 * Rewritten 2026-08-19 from a marker-based opt-in to a newline-based
 * opt-out (see this file's own header comment for the full research behind
 * the flip). The prior one-line abstract version, and later a version with
 * one concrete example, both still asked the model to *notice* a judgment
 * call and *act* on it by inserting a marker; this version asks for nothing
 * extra at all — just write it the way she'd actually type it, each
 * separate thought on its own line, which is the default a real texter
 * reaches for without thinking about it.
 *
 * The `[[together]]` example is deliberately concrete (an address), not
 * just named in the abstract ("a short list") — code review flagged that a
 * reply quoting genuine multi-line verbatim data (an address, something
 * `style.all`'s verbatim-data rule requires copying exactly) has no
 * mechanical guarantee of staying together post-flip, only this prompted
 * instruction. That's a real, disclosed limit, not a solved problem: this
 * is a soft instruction like every other judgment call in `persona.md`
 * (register-matching, the original `[[break]]`), not a hard backstop — a
 * concrete worked example is what this file's own history shows actually
 * moves the needle on a judgment call, not an abstract rule alone.
 */
export function buildBubbleInstruction(): string {
  return (
    `Text the way a person actually does: if what you're saying covers more than one genuinely ` +
    `separate thought — different people, facts, or topics, even inside one casual answer — just ` +
    `write each one on its own line, like you're sending a quick follow-up right after the first, ` +
    `instead of cramming it all into one paragraph. You don't need any special marker for this — ` +
    `every line becomes its own message automatically. For example, instead of "My dad's got this ` +
    `whole serious-desk-job energy, my mom's temper could clear a room, and the dog's definitely ` +
    `hiding something," write:\nMy dad's got this whole serious-desk-job energy.\nMy mom's temper ` +
    `could clear a room faster than a fire drill.\nAnd the dog's definitely hiding something.\n\n` +
    `A reply that's really just one point — a single fact, a short answer, a one-line joke — still ` +
    `stays on one line. If you're quoting something that genuinely has to stay together and read as ` +
    `one whole block — a short list, or verbatim multi-line detail like a full address someone gave ` +
    `you (e.g. "221B Baker Street, London NW1 6XE, UK") — wrap just that part in [[together]] and ` +
    `[[/together]] so it isn't split up, and never reword or re-line anything inside that wrapper.`
  );
}
