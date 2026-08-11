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
});
