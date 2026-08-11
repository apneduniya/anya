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
 * 6 rather than all 10: persona.md also warns that long persona prompts
 * measurably erode instruction-following, and the last four are the most
 * redundant with the ones above them. The array is hand-ordered so the six
 * that ship cover distinct behaviours — asking for confirmation, completing
 * it, reporting board data verbatim, refusing a capability she doesn't have,
 * the Creator honorific, and de-escalating between people — rather than six
 * variations on looking something up.
 */
export const FEW_SHOT_COUNT = 6;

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
