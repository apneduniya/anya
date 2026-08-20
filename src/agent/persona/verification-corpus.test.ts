import { describe, expect, it } from "vitest";
import { VERIFICATION_CORPUS } from "./verification-corpus.fixture.js";

/**
 * Mechanical checks only — the structural properties every reply must have
 * regardless of content. Voice-quality judgment (does this actually sound
 * like Anya, is the humor situational rather than inserted) stays a human
 * pass via `pnpm mock:whatsapp`, per `agents/workflows/testing.md`'s
 * treatment of the `llm-rubric` tier as review signal, not a blocking gate.
 */
describe("verification corpus — structural checks", () => {
  it("covers every category exactly once", () => {
    const categories = VERIFICATION_CORPUS.map((example) => example.category);
    expect(new Set(categories).size).toBe(categories.length);
  });

  it.each(VERIFICATION_CORPUS.map((example) => [example.category, example]))(
    "%s: no Markdown headers, bold, or bracketed links (WhatsApp markup only)",
    (_category, example) => {
      expect(example.response).not.toMatch(/^#/m);
      expect(example.response).not.toMatch(/\*\*/);
      expect(example.response).not.toMatch(/]\(/);
    },
  );

  it.each(VERIFICATION_CORPUS.map((example) => [example.category, example]))(
    "%s: no em dash, none of these categories are the formal exception",
    (_category, example) => {
      // Feedback on an earlier draft: heavy dash use reads as formal/bot-like
      // for someone chatting casually. style.chat's own rule reserves a dash
      // for a genuinely more formal reply, none of these categories are that.
      expect(example.response).not.toContain("—");
    },
  );

  it.each(VERIFICATION_CORPUS.map((example) => [example.category, example]))(
    "%s: stays within a generous length ceiling",
    (_category, example) => {
      const wordCount = example.response.trim().split(/\s+/).length;
      // style.chat says "about 100 words" for her own prose — a soft guideline, not every
      // category is a terse chat reply (mission-framing legitimately runs
      // longer), so this is a generous backstop against a runaway reply, not
      // an enforcement of the 60-word target itself.
      expect(wordCount).toBeLessThanOrEqual(70);
    },
  );

  it("disclaims real mind-reading wherever the telepathy joke appears", () => {
    const telepathyExamples = VERIFICATION_CORPUS.filter(
      (example) => example.requiresTelepathyDisclaimer,
    );
    expect(telepathyExamples.length).toBeGreaterThan(0);
    for (const example of telepathyExamples) {
      expect(example.response.toLowerCase()).toMatch(
        /no real mind-reading|not real|just checking/,
      );
    }
  });

  it('only uses the "Creator" honorific in the creator-contact example', () => {
    for (const example of VERIFICATION_CORPUS) {
      const usesCreator = /\bCreator\b/.test(example.response);
      expect(usesCreator).toBe(example.category === "creator-contact");
    }
  });

  it('never uses "Papa" or "Mama" as literal address text — "Creator" is the only equivalent honorific', () => {
    for (const example of VERIFICATION_CORPUS) {
      expect(example.response).not.toMatch(/\bpapa\b/i);
      expect(example.response).not.toMatch(/\bmama\b/i);
    }
  });
});
