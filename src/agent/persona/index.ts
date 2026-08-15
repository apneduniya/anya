/**
 * Loads and validates the character file, and assembles it into a system
 * prompt per persona.md's three-layer recipe: operational contract, then a
 * short voice layer, then a couple of few-shot examples matched to the
 * surface. Read from disk (not a static JSON import) so the zod validation
 * genuinely runs against what's on disk, not something a bundler already
 * trusted — same "validate every external input" discipline as the rest of
 * this repo, and the character file is external to the type system even
 * though it ships in this repo.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { AnyaError } from "../../lib/errors.js";
import { personaSchema, type Persona, type PersonaSurface } from "./schema.js";

const DEFAULT_CHARACTER_FILE = fileURLToPath(
  new URL("./anya.character.json", import.meta.url),
);

/** Thrown when the character file is missing, unreadable, or fails validation. */
export class PersonaLoadError extends AnyaError {}

export async function loadPersona(
  path: string = DEFAULT_CHARACTER_FILE,
): Promise<Persona> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    throw new PersonaLoadError(
      `could not read character file at '${path}'`,
      { path },
      { cause },
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    throw new PersonaLoadError(
      `character file at '${path}' is not valid JSON`,
      { path },
      { cause },
    );
  }

  const result = personaSchema.safeParse(json);
  if (!result.success) {
    throw new PersonaLoadError(
      `character file at '${path}' failed schema validation: ${result.error.message}`,
      { path },
    );
  }
  return result.data;
}

/**
 * How many few-shot examples reach a prompt.
 *
 * This was 2 while `messageExamples` grew to 10, so eight of them — every
 * example demonstrating the Creator honorific, the capability refusal, the
 * de-escalation, the telepathy aside — were dead weight in the character
 * file, and the persona was carried entirely by prose. persona.md's own
 * argument ("examples beat adjectives every time") was being made by a file
 * whose examples mostly never shipped.
 *
 * 7 rather than all 11 (raised from 6, 2026-08-15): real production messages
 * showed a confirmed, recurring failure none of the original six examples
 * anchored — asked for a joke, she reached for GDG/dev-humor puns instead of
 * her own canon voice, with nothing in the shipped set modeling a bare joke
 * request at all. One dedicated example (`messageExamples` 7).
 *
 * This constant briefly went to 8, adding a second example for a *missing
 * Google Meet link* — that one was reverted the same day. Checked against
 * elizaOS's own shipped default character (github.com/elizaOS/eliza,
 * `packages/shared/src/character-presets.characters.ts`) before deciding
 * how to fix this properly, rather than guessing: their 14 examples each
 * teach one *distinct, generalizable structural pattern* — "book me a
 * flight" → "I can't book things. I can find the cheapest dates and send
 * you the links" is the identical shape (state the limit in one line,
 * pivot to the closest thing you can actually do) already carried by this
 * file's own item 4 ("Anya can't post to LinkedIn herself... Anya can
 * draft the copy... though"). A second example for the identical shape
 * teaches the model nothing new; it just re-skins the same lesson with
 * different literal nouns, which is exactly the failure mode of hardcoding
 * a response per bug report instead of trusting a general pattern already
 * proven to transfer. The actual fix for that bug — never reciting
 * internal tool/vendor vocabulary — lives entirely in `system` prose
 * (see anya.character.json), which is where elizaOS's own default
 * character keeps the overwhelming majority of its behavioral rules too
 * ("Don't fake a result", "Don't promise... an ETA you cannot verify" are
 * both prose-only with at most one anchoring example each, never a
 * separate example per possible unconfirmed action).
 *
 * A second, related correction the same day: a "tell me more" follow-up
 * getting stonewalled after one good aside got fixed in `style.chat`
 * prose alone (the "occasional ≠ a one-line cap" clarification), not with
 * a third example — same reasoning, and the discipline this constant's own
 * count is now trying to hold going forward: prefer strengthening prose
 * that generalizes; add an example only for a genuinely new structural
 * pattern nothing else already teaches, never as a per-incident patch.
 *
 * persona.md's warning that long persona prompts erode instruction-
 * following is still true, which is why this is 7, not 11 — the four that
 * still don't ship (retro/telepathy joke, the poster nudge, the web3 lead
 * lookup, jargon confusion) remain genuinely more redundant with what
 * already ships than the joke example was.
 */
export const FEW_SHOT_COUNT = 7;

/**
 * Layer 1 (operational contract) + layer 2 (voice — bio, adjectives,
 * `topics`, `style.all` + the surface's own `style`, kept short on purpose:
 * persona.md says long persona prompts measurably erode instruction-
 * following) + layer 3 (a couple of matched few-shot examples).
 *
 * `messageExamples` backs "chat"; `postExamples` backs "post" (persona.md:
 * social copy is a different voice from chat replies — mixing them in would
 * leak the chat persona into brand copy). "report" gets **no** few-shot at
 * all — it has no dedicated example pool of its own, and reusing
 * `messageExamples`'s chat-shaped back-and-forth turns would leak chat
 * flavor ("heh", "waku waku", ...) into a surface `style.report` says should
 * confine persona to one opening and one closing line. `style.report`'s own
 * guidance is directive enough on its own without an example.
 */
export function buildSystemPrompt(
  persona: Persona,
  surface: PersonaSurface,
): string {
  const voice = [
    `Bio: ${persona.bio.join(" ")}`,
    `Personality: ${persona.adjectives.join(", ")}.`,
    // `topics` is chat-only. It is a list of what she's expected to *know
    // about*, and one entry is explicitly about her own personality —
    // "telepathy jokes, mood, the occasional aside about her own world".
    // Emitted on every surface, that landed in the post prompt directly
    // beside `style.post`'s "No 'heh', no persona quirks at all", handing the
    // model two contradictory instructions about the same output. The
    // existing leakage test missed it because it greps for four literal
    // catchphrases, none of which appear in the topics string.
    ...(surface === "chat"
      ? [`What you're expected to know about: ${persona.topics.join("; ")}.`]
      : []),
    `Style (all surfaces): ${persona.style.all.join(" ")}`,
    `Style (${surface}): ${persona.style[surface].join(" ")}`,
  ].join("\n");

  const fewShot =
    surface === "post"
      ? persona.postExamples
          .slice(0, FEW_SHOT_COUNT)
          .map((example) => `Example: ${example}`)
      : surface === "report"
        ? []
        : persona.messageExamples
            .slice(0, FEW_SHOT_COUNT)
            .map((ex) => `User: ${ex.input}\nAnya: ${ex.response}`);

  return [persona.system, voice, ...fewShot].join("\n\n");
}
