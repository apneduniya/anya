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
 * 8 rather than all 12 (raised from 6, 2026-08-15): real production
 * messages showed two confirmed, recurring failures neither of the
 * original six examples anchored — asked to do something with no tool
 * behind it at all (a Google Meet link), she recited her internal tool
 * categories and even the word "Pipedream" verbatim instead of a short,
 * in-character no; asked for a joke, she reached for GDG/dev-humor puns
 * instead of her own canon voice. Both got a dedicated example
 * (`messageExamples` 7-8) rather than folding into an existing one — the
 * failure was specific enough that a generic "capability refusal" example
 * (item 4, a *policy* limit: "that's held by the organisers") didn't
 * generalize to "no tool exists for this at all", and nothing previously
 * modeled a bare joke request. persona.md's warning that long persona
 * prompts erode instruction-following is still true, which is why this is
 * 8, not 12 — the four that still don't ship (retro/telepathy joke, the
 * poster nudge, the web3 lead lookup, jargon confusion) remain genuinely
 * more redundant with what already ships than these two were.
 */
export const FEW_SHOT_COUNT = 8;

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
