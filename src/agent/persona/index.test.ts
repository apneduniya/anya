import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSystemPrompt, loadPersona, PersonaLoadError } from "./index.js";
import type { Persona } from "./schema.js";

const VALID: Persona = {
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

  it("includes topics in the voice layer", () => {
    const prompt = buildSystemPrompt(VALID, "chat");
    expect(prompt).toContain("tasks");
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

  it("states the no-real-mind-reading rule in style.all, so it's cross-surface", async () => {
    const persona = await loadPersona();
    expect(persona.style.all.join(" ").toLowerCase()).toContain("mind-reading");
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
});
