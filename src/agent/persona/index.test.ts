import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  FEW_SHOT_COUNT,
  loadPersona,
  PersonaLoadError,
} from "./index.js";
import type { Persona } from "./schema.js";

const VALID: Persona = {
  name: "Anya",
  system: "operational contract",
  bio: ["bio line"],
  adjectives: ["earnest"],
  topics: ["tasks"],
  messageExamples: [{ input: "hi", response: "Anya says hi" }],
  postExamples: ["post copy"],
  style: {
    all: ["never invent a fact"],
    chat: ["under 60 words"],
    post: ["no third person"],
    report: ["numbers first"],
  },
};

describe("loadPersona", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "anya-persona-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("loads and validates the real shipped character file", async () => {
    const persona = await loadPersona();
    expect(persona.system.length).toBeGreaterThan(0);
    expect(persona.messageExamples.length).toBeGreaterThan(0);
  });

  it("throws PersonaLoadError for a missing file", async () => {
    await expect(loadPersona(join(dir, "missing.json"))).rejects.toThrow(
      PersonaLoadError,
    );
  });

  it("throws PersonaLoadError for invalid JSON", async () => {
    const path = join(dir, "bad.json");
    await writeFile(path, "{not json", "utf8");
    await expect(loadPersona(path)).rejects.toThrow(PersonaLoadError);
  });

  it("throws PersonaLoadError for an unknown top-level key (strict schema)", async () => {
    const path = join(dir, "unknown-key.json");
    await writeFile(
      path,
      JSON.stringify({ ...VALID, extraField: "nope" }),
      "utf8",
    );
    await expect(loadPersona(path)).rejects.toThrow(PersonaLoadError);
  });

  it("throws PersonaLoadError when a required field is missing", async () => {
    const path = join(dir, "missing-field.json");
    const { system: _system, ...withoutSystem } = VALID;
    await writeFile(path, JSON.stringify(withoutSystem), "utf8");
    await expect(loadPersona(path)).rejects.toThrow(PersonaLoadError);
  });
});

describe("buildSystemPrompt", () => {
  it("includes the operational contract, voice layer, and few-shot examples for 'chat'", () => {
    const prompt = buildSystemPrompt(VALID, "chat");
    expect(prompt).toContain("operational contract");
    expect(prompt).toContain("earnest");
    expect(prompt).toContain("under 60 words");
    expect(prompt).toContain("Anya says hi");
  });

  it("uses postExamples, not messageExamples, for the 'post' surface", () => {
    const prompt = buildSystemPrompt(VALID, "post");
    expect(prompt).toContain("post copy");
    expect(prompt).not.toContain("Anya says hi");
  });

  it("selects the surface-specific style block, not another surface's", () => {
    const chat = buildSystemPrompt(VALID, "chat");
    const report = buildSystemPrompt(VALID, "report");
    expect(chat).toContain("under 60 words");
    expect(report).not.toContain("under 60 words");
    expect(report).toContain("numbers first");
  });

  it("includes topics in the chat voice layer", () => {
    const prompt = buildSystemPrompt(VALID, "chat");
    expect(prompt).toContain("tasks");
  });

  // `topics` is a list of what she's expected to know about, and one real
  // entry is explicitly about her own personality. Emitted on every surface,
  // that put "telepathy jokes, mood, the occasional aside about her own
  // world" into the post prompt right beside `style.post`'s "No persona
  // quirks at all" — two contradictory instructions about one output.
  it("omits topics from the post and report surfaces", () => {
    for (const surface of ["post", "report"] as const) {
      expect(buildSystemPrompt(VALID, surface)).not.toContain(
        "What you're expected to know about",
      );
    }
  });

  it("gives 'report' no few-shot at all, so chat-shaped dialogue turns can't leak in", () => {
    const report = buildSystemPrompt(VALID, "report");
    expect(report).not.toContain("Anya says hi");
    expect(report).not.toContain("User:");
  });
});

describe("real character file — flavor leakage and required content", () => {
  // The exact chat-flavor markers added for the "chat" surface — none of
  // these should ever be reachable from "post" (persona.md's brand-voice
  // surface) or "report" (numbers-first, persona confined to one opening and
  // one closing line). Deliberately excludes "heh": `style.post` legitimately
  // *names* it ("No \"heh\"...") as the very rule that forbids it — a literal
  // substring check on that word would flag the guard rule itself as a leak.
  const CHAT_ONLY_MARKERS = ["waku waku", "~nya", "creator", "👁️👁️"];

  it("does not leak chat-only flavor into the post surface", async () => {
    const persona = await loadPersona();
    const post = buildSystemPrompt(persona, "post").toLowerCase();
    for (const marker of CHAT_ONLY_MARKERS) {
      expect(post).not.toContain(marker.toLowerCase());
    }
    // ...and the guard rule that forbids "heh" is still the one shipping.
    expect(persona.style.post.join(" ")).toContain('"heh"');
  });

  it("does not leak chat-only flavor into the report surface", async () => {
    const persona = await loadPersona();
    const report = buildSystemPrompt(persona, "report").toLowerCase();
    for (const marker of CHAT_ONLY_MARKERS) {
      expect(report).not.toContain(marker.toLowerCase());
    }
  });

  /**
   * The marker list above is necessary but not sufficient, and that gap was
   * real: `topics` gained an entry describing her personality ("telepathy
   * jokes, mood, the occasional aside about her own world"), it was emitted
   * on every surface, and both leakage tests stayed green because none of the
   * four literal markers appear in that sentence. Assert the *whole field*
   * is absent rather than a hand-maintained list of its catchphrases.
   */
  it("keeps every chat-only persona field out of the post and report surfaces", async () => {
    const persona = await loadPersona();
    for (const surface of ["post", "report"] as const) {
      const prompt = buildSystemPrompt(persona, surface);
      for (const topic of persona.topics) {
        expect(prompt).not.toContain(topic);
      }
      for (const example of persona.messageExamples) {
        expect(prompt).not.toContain(example.response);
      }
      expect(prompt).not.toContain(persona.style.chat.join(" "));
    }
  });

  /**
   * `FEW_SHOT_COUNT` sat at 2 while this file grew to 10 examples, so eight
   * of them — every one added to deepen the persona — were dead weight nobody
   * noticed, because nothing compared the two numbers. This is that check.
   */
  it("actually ships the few-shot examples the character file carries", async () => {
    const persona = await loadPersona();
    const chat = buildSystemPrompt(persona, "chat");
    const shipped = persona.messageExamples.filter((example) =>
      chat.includes(example.response),
    );
    expect(shipped.length).toBe(FEW_SHOT_COUNT);
    expect(persona.messageExamples.length).toBeGreaterThanOrEqual(
      FEW_SHOT_COUNT,
    );
  });

  /**
   * Order matters as much as count: the examples that ship are the first
   * `FEW_SHOT_COUNT`, so the behaviours worth demonstrating have to be at the
   * top of the array. These are the ones this persona exists to show.
   */
  it("leads with the examples that demonstrate distinct behaviours", async () => {
    const persona = await loadPersona();
    const chat = buildSystemPrompt(persona, "chat");
    expect(chat).toContain("Confirm and Anya will make it happen?"); // asks before writing
    expect(chat).toContain("Waku waku"); // completes the confirmation, with mood
    expect(chat).toContain("Anya can't post to LinkedIn herself"); // refuses a capability
    expect(chat).toContain("On it, Creator"); // the Creator honorific
    expect(chat).toContain("let's not pile on Rahul"); // de-escalates
    expect(chat).toContain("totally normal, totally boring job"); // an in-character joke
    expect(chat).toContain("peeked, 3 open"); // matches a casual sender's own register
    expect(chat).toContain("promise~nya"); // the only correctly-formed "~nya" example
    expect(chat).toContain("'five more minutes' round three"); // situational irony over invented anecdote
  });

  /**
   * Real production bug (2026-08-15): asked for something with no tool
   * behind it at all, Anya recited her internal tool categories and the
   * word "Pipedream" verbatim — a person has no reason to hear either.
   * `system`'s own rule against this is only as good as nothing later
   * undoing it by example; this guards the *shipped few-shot* half of that
   * fix specifically; the `system` string is deliberately exempt since it
   * has to name these words in order to forbid them.
   */
  it("never uses internal system/vendor vocabulary in a shipped messageExample response", async () => {
    const persona = await loadPersona();
    const banned = ["pipedream", "automation", "mcp", "toolbelt", "cron"];
    for (const example of persona.messageExamples.slice(0, FEW_SHOT_COUNT)) {
      const lower = example.response.toLowerCase();
      for (const word of banned) {
        expect(lower).not.toContain(word);
      }
    }
  });

  /**
   * Real production bug (2026-08-15): with no shipped example of the
   * "~nya" flourish to imitate (it sat one slot past FEW_SHOT_COUNT until
   * this same investigation moved it in — see FEW_SHOT_COUNT's own doc
   * comment), the model rendered it inconsistently in real chat — a bare
   * trailing "~" with nothing after it (reads as a cut-off message), or
   * the two reversed ("nya~"). Guards the shipped *source* examples stay
   * unambiguous, so a future edit can't quietly reintroduce that gap.
   */
  it('every "~" in a messageExamples response is part of a correctly-formed "~nya"', async () => {
    const persona = await loadPersona();
    for (const example of persona.messageExamples) {
      const tildes = example.response.match(/~/g) ?? [];
      for (const _ of tildes) {
        expect(example.response).not.toMatch(/nya~/); // reversed
        expect(example.response).not.toMatch(/~(?!nya)/); // bare, or followed by anything but "nya"
      }
    }
  });

  it("states the no-real-mind-reading rule in style.all, so it's cross-surface", async () => {
    const persona = await loadPersona();
    expect(persona.style.all.join(" ").toLowerCase()).toContain("mind-reading");
  });

  /**
   * Real gap this guards against: adaptive register (lowercase, brevity)
   * is about Anya's own prose only. Without an explicit carve-out, nothing
   * stops that instinct from bleeding into a bolded task title, a name, a
   * date, or an ID she's required to copy verbatim (style.all) — which
   * would be a real data-accuracy regression dressed up as a style fix.
   */
  it("scopes register-matching to her own prose, never the verbatim data she reports", async () => {
    const persona = await loadPersona();
    const chatStyle = persona.style.chat.join(" ").toLowerCase();
    expect(chatStyle).toContain("check the actual casing and punctuation");
    expect(chatStyle).toContain("never re-cased or reworded to fit the mood");
  });

  it("includes every topic in the assembled chat prompt", async () => {
    const persona = await loadPersona();
    const chat = buildSystemPrompt(persona, "chat");
    for (const topic of persona.topics) {
      expect(chat).toContain(topic);
    }
  });

  it("has no em dash in any chat messageExample response — casual, not bot-formal", async () => {
    const persona = await loadPersona();
    for (const example of persona.messageExamples) {
      expect(example.response).not.toContain("—");
    }
  });

  /**
   * "Papa"/"Mama" belong to her canon parents only — the GDG adaptation's
   * one equivalent honorific is "Creator", scoped to a configured creator
   * contact (see "The Creator concept" in persona.md). Neither word may ever
   * appear as literal address text anywhere the model could pick it up as an
   * example to imitate — a regression here means some future edit
   * reintroduced exactly the failure a research pass on the JSON already
   * caught and rejected once (generalizing "Papa" to every member).
   */
  it('never uses "Papa" or "Mama" as literal address text anywhere in the shipped character file', async () => {
    const persona = await loadPersona();
    // style.all and style.chat are deliberately excluded here — they're the
    // two places these words are EXPECTED to appear, as the rule text
    // forbidding them and (in style.chat) the warmth comparison point for
    // the Creator honorific. Everything else is output-shaped content the
    // model could directly imitate, and none of it should ever need either
    // word: `system`/`bio` describe her, `messageExamples`/`postExamples`
    // are literal few-shot text, and `style.post`/`style.report` are surfaces
    // that have no reason to mention either honorific at all.
    const haystacks = [
      persona.system,
      ...persona.bio,
      ...persona.messageExamples.flatMap((e) => [e.input, e.response]),
      ...persona.postExamples,
      ...persona.style.post,
      ...persona.style.report,
    ];
    for (const text of haystacks) {
      expect(text).not.toMatch(/\bpapa\b/i);
      expect(text).not.toMatch(/\bmama\b/i);
    }
    // Assert the rule is actually still there, rather than exempting
    // style.all/style.chat from the check above and never verifying anything
    // replaced them.
    const allStyle = persona.style.all.join(" ").toLowerCase();
    const chatStyle = persona.style.chat.join(" ").toLowerCase();
    expect(allStyle).toContain("papa");
    expect(allStyle).toMatch(/never say.*papa|papa.*never/);
    expect(chatStyle).toContain("papa");
  });
});
