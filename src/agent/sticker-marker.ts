/**
 * The `[[sticker:mood]]` convention: the model ends its reply with this
 * marker when a sticker genuinely fits, `turn.ts` strips it out of the
 * visible text and turns it into `AgentTurnResult.sticker`.
 *
 * Enum-constrained by construction (`isStickerMood`), not free text — chosen
 * deliberately over the alternative real projects use. Research surveying
 * WhatsApp bots and LLM-driven sticker/reaction tools (2026-08-11) found
 * exactly one credible prior-art example of this exact shape (a Zalo bot
 * generating a `Pydantic` enum dynamically from its sticker manifest's own
 * keys) and, separately, one real published MCP tool (`send_sticker` on
 * `aiteks-ltda/mcp-evolution-whatsapp-api`) whose schema is a bare
 * `z.string()` with **no constraint at all** — the model can pass anything.
 * `isStickerMood` is what stands between this feature and that failure
 * mode: an invalid or hallucinated mood is silently dropped, never sent.
 */
import {
  isStickerMood,
  STICKER_MOODS,
  type StickerMood,
} from "./persona/stickers/manifest.js";

const MARKER_PATTERN = /\[\[sticker:([a-zA-Z0-9_]+)\]\]/gi;

export interface ExtractedReply {
  readonly text: string;
  /** The first marker whose mood validated, or null — if the model emits
   * more than one, every marker is still stripped from the visible text,
   * but only ever at most one sticker is sent. */
  readonly sticker: StickerMood | null;
}

export function extractStickerMarker(rawText: string): ExtractedReply {
  let sticker: StickerMood | null = null;
  const text = rawText
    .replace(MARKER_PATTERN, (_match, mood: string) => {
      if (sticker === null && isStickerMood(mood)) sticker = mood;
      return "";
    })
    .trim();
  return { text, sticker };
}

/** One line added to the system prompt so the model knows the convention
 * and the exact, closed set of valid moods — kept to one line on purpose
 * (persona.md: long persona prompts measurably erode instruction-following). */
export function buildStickerInstruction(): string {
  return (
    `When it genuinely fits your mood or the moment (not every reply needs one), ` +
    `end your reply with exactly one marker on its own, [[sticker:mood]], chosen ` +
    `from: ${STICKER_MOODS.join(", ")}. Never invent a mood not in this list.`
  );
}
