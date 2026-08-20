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
 * 8 (2026-08-15, a separate change): a genuinely new axis, not a bug-report
 * patch. Checked against a real product before writing anything — Poke
 * (github.com/EliFuzz/awesome-system-prompts, its own leaked prompt
 * guidelines) states its actual rule as adapting to the *sender's* own
 * texting register (lowercase if they're lowercase, length roughly matching
 * theirs), not a fixed style of its own — and that adaptive framing is
 * exactly what Communication Accommodation Theory (Giles & Ogay 2007)
 * predicts builds rapport, corroborated by later HCI work finding style
 * *mismatch* between a user and a conversational agent measurably hurts
 * satisfaction and trust. A real user's own conversation with Anya showed
 * precisely that mismatch: consistently lowercase, loose-punctuation,
 * short-burst messages met with fully composed, proper-case prose every
 * time. New `messageExamples` entry (4) demonstrates the adaptive case
 * directly alongside its own non-adaptive twin (3) — same data, two
 * registers — because, like the `[[break]]` marker's own documented lesson
 * (`bubble-marker.ts`), this is a judgment call an abstract rule alone
 * wasn't trusted to steer; unlike the meet-link case above, nothing already
 * shipped taught this specific axis, so this one earns its place rather
 * than re-skinning an existing lesson.
 *
 * Honest result, live-verified rather than assumed: this works *some* of
 * the time, not reliably — several real prompts through a real session
 * showed a mismatched instruction correctly adapting once, then the same
 * wording (after being made more mechanical) both fixing a previously-failed
 * case and losing a previously-successful one on a different prompt. That's
 * plain model stochasticity on a soft style instruction, not something a
 * wording tweak reliably fixes — a fundamentally weaker guarantee than this
 * file's hard, code-enforced backstops elsewhere (`bubble-marker.ts`'s
 * `MAX_BUBBLES_PER_TURN`, `expression-cooldown.ts`'s emoji-density cap). No
 * safe mechanical enforcement exists for this one specifically: reliably
 * telling "her own prose" apart from a real proper noun or verbatim data
 * sitting outside a `*bold*` marker is a genuine NLP problem, not a regex,
 * and getting it wrong would corrupt real data — worse than the
 * inconsistent styling this exists to improve. Shipped anyway because *some*
 * correct mirroring beats the prior baseline of zero (every message Anya had
 * sent before this was fully composed prose regardless of the sender's own
 * register) — see persona.md's own section on this for the full write-up,
 * including what a future attempt at improving reliability further might try.
 *
 * persona.md's warning that long persona prompts erode instruction-
 * following is still true, which is why this was 8, not 12 — the four that
 * still didn't ship (retro/telepathy joke, the poster nudge, the web3 lead
 * lookup, jargon confusion) were judged genuinely more redundant with what
 * already shipped than either of the two above.
 *
 * 9 (2026-08-15, later the same day — a correction to the judgment call
 * directly above, made with real evidence instead of guessing): that
 * "redundant" call about the retro/telepathy example was wrong specifically
 * for "~nya". It's the *only* `messageExamples` entry anywhere in the whole
 * character file that demonstrates the "~nya" flourish `style.chat` names
 * ("An occasional 'heh' or a '~nya' flourish is fine"), and it was sitting
 * one slot past the cutoff — meaning the model had never once seen a
 * concrete rendering of it, only the bare prose rule. A live query against
 * this chat's own real `messages` history found the result exactly that
 * absence predicts: 37 of 263 of Anya's own sent messages contain a tilde,
 * and a meaningful share of those are *malformed* — a bare trailing "~"
 * with nothing after it ("...meetings after~"), or the two characters
 * reversed ("nya~" instead of "~nya"). A trailing lone "~" reads to a human
 * as a cut-off, unfinished message, which is exactly the live complaint
 * that prompted this investigation. Same root cause `bubble-marker.ts`'s
 * own documented lesson already names: an abstract style rule alone isn't
 * reliably enough to steer correct reproduction of a specific token pattern
 * — it needs at least one concrete example actually reaching the prompt.
 * Shipping this one costs one more example on top of an already-justified
 * 8, in exchange for the model finally having a real, correctly-formed
 * "~nya" to imitate instead of guessing at what two prose words describe.
 *
 * 10 (2026-08-19, code review on PR #28, same root cause caught a *third*
 * time): the PR's own new humor-section prose in persona.md claims the
 * "five more minutes, round three" example (`messageExamples` index 9 — the
 * *tenth* entry) demonstrates situational irony over invented personal-
 * anecdote humor, the exact shape that PR was nudging `style.chat` toward.
 * At `FEW_SHOT_COUNT = 9`, `.slice(0, 9)` ships indices 0-8 only — that
 * exact example never reached a real prompt, making the PR's own claim
 * false. Same mistake as the "~nya" case eight lines up: writing prose that
 * assumes a specific example ships without checking it against
 * `FEW_SHOT_COUNT`. Bumped by one specifically to ship this one, not a
 * return to "more is always better" — persona.md's own long-prompt warning
 * still holds.
 */
export const FEW_SHOT_COUNT = 10;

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
