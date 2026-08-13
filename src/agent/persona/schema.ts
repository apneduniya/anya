/**
 * Anya's character-file schema (agents/product/persona.md). Structure borrowed
 * from ElizaOS's character schema — the format, not the framework
 * (persona.md: "Borrow the character file format. Do not borrow the
 * framework."). `.strict()` throughout so an unknown key is a load-time
 * error, not a silently ignored typo — same discipline as every other
 * external input in this repo.
 */
import { z } from "zod";

const messageExampleSchema = z
  .object({
    input: z.string().min(1),
    response: z.string().min(1),
  })
  .strict();

/**
 * The four surfaces Anya speaks on (persona.md extends Eliza's three —
 * `all`/`chat`/`post` — with a fourth, `report`, for post-event summaries).
 * Each is a list of short guideline strings, not prose, so the assembly step
 * can select a handful rather than parse a paragraph.
 */
const styleSchema = z
  .object({
    all: z.array(z.string().min(1)).min(1),
    chat: z.array(z.string().min(1)).min(1),
    post: z.array(z.string().min(1)).min(1),
    report: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const personaSchema = z
  .object({
    /** What she is called. The character file owns her identity, so anything
     * that needs to recognise her by name reads it from here — notably
     * `agent/triggers.ts`'s name-keyword rule, which used to hardcode the
     * literal `"anya"` and would have silently stopped matching if this file
     * ever named her something else. */
    name: z.string().min(1),
    /** Operational contract — tool rules, output shape, the verbatim-data
     * rule. Kept separate from voice on purpose (persona.md). */
    system: z.string().min(1),
    /** Who she is, a few short lines. */
    bio: z.array(z.string().min(1)).min(1),
    /** Cheap voice anchors. */
    adjectives: z.array(z.string().min(1)).min(1),
    /** What she is expected to know about. */
    topics: z.array(z.string().min(1)).min(1),
    /** Few-shot examples for chat replies. */
    messageExamples: z.array(messageExampleSchema).min(1),
    /** Few-shot examples for social copy — a different voice, see style.post. */
    postExamples: z.array(z.string().min(1)),
    style: styleSchema,
  })
  .strict();

export type Persona = z.infer<typeof personaSchema>;
export type PersonaSurface = keyof Persona["style"];
