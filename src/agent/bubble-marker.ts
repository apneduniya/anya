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
 * What Anya is told about the convention.
 *
 * The original one-line version (matching `sticker-marker.ts`'s own
 * "long persona prompts measurably erode instruction-following" reasoning)
 * measured, live, as too weak to actually change behavior — found 2026-08-15
 * from a real reported case: asked "tell me something from your family",
 * Anya answered with three clearly distinct facts (dad, mom, the dog) run
 * together in one flowing paragraph, zero `[[break]]`. Reproduced 3/3 via
 * `pnpm mock:whatsapp` against the real model on similarly-shaped casual
 * questions (a second family riff, a "hobbies + weird habit" question) —
 * every one stayed a single bubble. The instruction only reliably worked
 * earlier when a message *explicitly* asked for separate items ("three
 * separate quick updates... not one paragraph") — i.e. it wasn't steering
 * the model's own judgment at all, only echoing a structure the human had
 * already spelled out.
 *
 * Unlike the sticker/retract markers — a closed-set label or a boolean, where
 * one line is genuinely enough — this one asks for a judgment call ("is this
 * more than one thought"), and an abstract rule turned out not to be enough
 * to steer that judgment; a concrete example is. This is still short and
 * still narrow about *when* (a single flowing point still needs zero
 * breaks), it just now shows rather than only tells.
 */
export function buildBubbleInstruction(): string {
  return (
    `If your reply covers more than one genuinely separate thought — different people, facts, ` +
    `or topics, even inside one casual answer — send each as its own short message by putting ` +
    `the marker [[break]] on its own between them, the way a person keeps typing after hitting ` +
    `send instead of cramming it all into one paragraph. For example, instead of "My dad's got ` +
    `this whole serious-desk-job energy, my mom's temper could clear a room, and the dog's ` +
    `definitely hiding something," write: "My dad's got this whole serious-desk-job energy. ` +
    `[[break]] My mom's temper could clear a room faster than a fire drill. [[break]] And the ` +
    `dog's definitely hiding something." A reply that's really just one point — a single fact, ` +
    `a short answer, a one-line joke — still needs zero breaks.`
  );
}
