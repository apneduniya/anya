/**
 * The `[[break]]` convention: Anya inserts this marker between genuinely
 * separate thoughts in a reply when she'd naturally send them as several
 * short WhatsApp messages rather than one long paragraph — the way a person
 * keeps typing after hitting send. Modelled directly on the `[[sticker:mood]]`
 * / `[[retract]]` markers (ADR 0012, `sticker-marker.ts`/`retract-marker.ts`):
 * a structural intent the model signals inline in its own text, extracted by
 * code, never an MCP tool call (the same reasoning applies here as there —
 * this is "part of what to say," not an external system integration).
 *
 * Unlike those two, this marker doesn't produce a boolean/single value — it
 * *splits* the text into an ordered list of pieces ("bubbles"), each of which
 * `handle-message.ts` sends as its own WhatsApp message (still passed through
 * `chunk-message.ts`'s existing length-based safety net individually, in case
 * any one bubble the model wrote is itself over one WhatsApp message's worth).
 *
 * `MAX_BUBBLES_PER_TURN` is a hard backstop, not a suggestion — the same
 * "never fully trust the model's own judgment on quantity, always backstop
 * mechanically" posture `expression-cooldown.ts`'s `enforceExpressionBudget`
 * already takes for stickers/emoji density. Excess trailing pieces are
 * merged back into the last allowed bubble (joined with a space), never
 * dropped — losing content is worse than one overlong final bubble.
 */

const MARKER_PATTERN = /\[\[break\]\]/gi;

/**
 * Matches OpenClaw's own documented conversational-design guidance ("avoid
 * more than 3 messages in a row") with one bubble of headroom, since this is
 * a hard mechanical cap rather than a soft style preference.
 */
export const MAX_BUBBLES_PER_TURN = 4;

/**
 * Splits `rawText` on every `[[break]]` occurrence, trims each resulting
 * piece, and drops any that end up empty (consecutive markers, or one at the
 * very start/end of the text). Never returns fewer than one entry: when no
 * marker is present at all, this degrades to `[rawText.trim()]` — the exact
 * "behaves like today" invariant every caller depends on.
 *
 * The one genuinely degenerate case — the text is nothing but marker(s) and
 * whitespace, so splitting leaves zero non-empty pieces — falls back to the
 * marker-stripped, trimmed whole text as a single bubble (which is simply
 * `""` if the model truly said nothing at all) rather than an empty array.
 */
export function extractBubbleMarkers(rawText: string): readonly string[] {
  const pieces = rawText
    .split(MARKER_PATTERN)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0);

  if (pieces.length === 0) {
    return [rawText.replace(MARKER_PATTERN, "").trim()];
  }
  if (pieces.length <= MAX_BUBBLES_PER_TURN) return pieces;

  const kept = pieces.slice(0, MAX_BUBBLES_PER_TURN - 1);
  const overflow = pieces.slice(MAX_BUBBLES_PER_TURN - 1).join(" ");
  return [...kept, overflow];
}

/**
 * What Anya is told about the convention. Kept to one line deliberately,
 * same reasoning `sticker-marker.ts`'s own instruction gives: long persona
 * prompts measurably erode instruction-following (persona.md's own stated
 * concern). Deliberately narrow about *when*: genuinely separate thoughts,
 * not mechanical per-sentence splitting — most short replies need zero.
 */
export function buildBubbleInstruction(): string {
  return (
    `If you have more than one genuinely separate thought to share, you may split your reply ` +
    `into multiple short messages by putting the marker [[break]] on its own between them — ` +
    `like continuing to type after hitting send, the way a person actually texts. Use this ` +
    `sparingly: most short replies need zero breaks, and never use it to split a single ` +
    `sentence or one continuous thought into pieces.`
  );
}
