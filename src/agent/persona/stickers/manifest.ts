/**
 * Anya's sticker set — reviewed, committed data, the same discipline as
 * `tools/pipedream/tool-classification.ts`: every mood name here was assigned
 * by actually looking at the sticker (not guessed from a filename or an
 * ID), specifically so the model's tool-call enum is unambiguous enough to
 * pick correctly and never send something off-character.
 *
 * **Provenance**: sourced 2026-08-11 from a fan-made "Anya Forger SpyxFamily"
 * WhatsApp sticker pack on sticker.fan (30 stickers, WebP, ~370px). Every
 * file here was visually reviewed before naming. **Two of the pack's 30
 * stickers were deliberately excluded**, not just left unmapped: one
 * depicted a different character entirely (a mic-holding figure with a
 * different hairstyle/colour, inconsistent with Anya — likely an unrelated
 * sticker mixed into the pack), and one had a muted brown/grey colour
 * palette and different hair colour that could not be confidently confirmed
 * as Anya rather than a different character's "gloomy" pose. Excluding both
 * costs nothing (the remaining 22 already cover the useful mood range) and
 * directly serves the point of this whole exercise: a wrong pick would
 * spoil the persona, so an uncertain pick is worse than a missing one.
 *
 * **Known, accepted risk, not a new one**: this is a fan-made asset of a
 * copyrighted character, same as Anya's entire voice already is
 * (`agents/product/persona.md`: "Anya speaks in the voice of the character
 * from SPY×FAMILY"). Using fan-sourced stickers of the same character for a
 * non-commercial community chapter bot is consistent with that
 * already-accepted posture, not a new category of exposure — but it is
 * still worth naming explicitly here rather than treating it as a
 * non-issue.
 *
 * A mood NOT in this manifest is simply not offered to the model — not via a
 * tool call, but via the `[[sticker:mood]]` text-marker convention (ADR
 * 0012, `agent/sticker-marker.ts`): `STICKER_MOODS` (an enum of exactly
 * these keys) is what `isStickerMood` validates a marker's mood against, so
 * there is no way for a marker to name a mood this file doesn't define.
 *
 * **Coverage gap, by design, not an oversight**: several emotional
 * registers `agents/product/persona.md`'s "Modes" section names (e.g.
 * worried, proud, disappointed, serious) have no exact match here. Don't
 * add a new sticker asset to fill a gap — every entry above was visually
 * reviewed before naming, and an unreviewed asset is exactly the risk this
 * discipline exists to avoid. Those registers are expressed through wording
 * alone; sticker use stays optional (`buildStickerInstruction`: "not every
 * reply needs one").
 */
import { fileURLToPath } from "node:url";

export interface StickerEntry {
  /** One line a model (or a human reading this file) can use to judge
   * whether a moment actually calls for this mood — not just the mood word
   * alone, which is often ambiguous out of context. */
  readonly description: string;
  /** Absolute path to the sticker's `.webp` file on disk. */
  readonly path: string;
}

function stickerPath(fileName: string): string {
  return fileURLToPath(new URL(`./${fileName}`, import.meta.url));
}

export const STICKER_MANIFEST: Readonly<Record<string, StickerEntry>> = {
  surprised: {
    description:
      "Wide-eyed, mouth open — caught off guard by something unexpected.",
    path: stickerPath("surprised.webp"),
  },
  content: {
    description: "Eyes closed, gentle smile — calm and quietly pleased.",
    path: stickerPath("content.webp"),
  },
  excited: {
    description:
      "Bright wide eyes, holding something up eagerly — enthusiastic anticipation.",
    path: stickerPath("excited.webp"),
  },
  delighted: {
    description:
      "Big open grin, bright eyes — genuinely thrilled about something.",
    path: stickerPath("delighted.webp"),
  },
  amused: {
    description:
      "Hand over mouth, eyes closed happily — quietly giggling at something.",
    path: stickerPath("amused.webp"),
  },
  smug: {
    description:
      "Sly, closed-eye grin — pleased with herself, a little mischievous.",
    path: stickerPath("smug.webp"),
  },
  confused: {
    description:
      "Both hands up, puzzled expression — genuinely doesn't understand something.",
    path: stickerPath("confused.webp"),
  },
  affectionate: {
    description: "Arms open, hearts nearby — warm, fond, caring about someone.",
    path: stickerPath("affectionate.webp"),
  },
  mind_reading: {
    description:
      'Extreme close-up of one glowing eye — her signature mind-reading moment. Maps onto "just peeked at something" (persona.md\'s own example: "Anya peeked at the Notion doc") — use for a tool-call reveal, not everyday surprise.',
    path: stickerPath("mind_reading.webp"),
  },
  determined: {
    description:
      "Fist raised, focused expression — resolved to do something, motivated.",
    path: stickerPath("determined.webp"),
  },
  cozy: {
    description:
      "Hugging a stuffed toy, eyes closed — comforted, settled, at ease.",
    path: stickerPath("cozy.webp"),
  },
  playful: {
    description:
      "Sliding around on a couch, small and silly — being goofy, not serious.",
    path: stickerPath("playful.webp"),
  },
  anticipation: {
    description:
      'Wide eyes, bright light, holding something with both hands — eager "waku waku" anticipation before something good.',
    path: stickerPath("anticipation.webp"),
  },
  assertive: {
    description: "Pointing upward, declaring something with conviction.",
    path: stickerPath("assertive.webp"),
  },
  shocked: {
    description: "Hand over mouth, startled eyes — alarmed by unwelcome news.",
    path: stickerPath("shocked.webp"),
  },
  panicked: {
    description:
      "Extremely wide, distressed eyes — overwhelmed, close to losing composure.",
    path: stickerPath("panicked.webp"),
  },
  annoyed: {
    description:
      "Clenched fist, mild frown — grumpy or mildly irritated, not furious.",
    path: stickerPath("annoyed.webp"),
  },
  admiring: {
    description:
      "Sparkly wide eyes, soft blush — impressed or in awe of something.",
    path: stickerPath("admiring.webp"),
  },
  sneaky: {
    description:
      "Peeking with a cheeky grin — up to something a little mischievous.",
    path: stickerPath("sneaky.webp"),
  },
  calm: {
    description:
      "Neutral stance, hands together — waiting patiently, nothing urgent.",
    path: stickerPath("calm.webp"),
  },
  grateful: {
    description:
      "Hands clasped as if praying, soft smile — sincerely thankful.",
    path: stickerPath("grateful.webp"),
  },
  relaxed: {
    description: "Drinking from a cup, eyes closed — unwinding, at ease.",
    path: stickerPath("relaxed.webp"),
  },
} as const;

export type StickerMood = keyof typeof STICKER_MANIFEST;

export const STICKER_MOODS = Object.keys(
  STICKER_MANIFEST,
) as readonly StickerMood[];

export function isStickerMood(value: string): value is StickerMood {
  return Object.hasOwn(STICKER_MANIFEST, value);
}
