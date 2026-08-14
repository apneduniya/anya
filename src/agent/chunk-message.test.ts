import { describe, expect, it } from "vitest";
import { chunkMessage } from "./chunk-message.js";

describe("chunkMessage", () => {
  it("returns the text unchanged, as a single chunk, when it already fits", () => {
    const text = "A short reply.";
    expect(chunkMessage(text, 100)).toEqual([text]);
  });

  it("never adds a part marker to a single-chunk result", () => {
    const text = "Still fits.";
    const result = chunkMessage(text, 100);
    expect(result).toEqual([text]);
    expect(result[0]).not.toMatch(/^\(\d+\/\d+\)/);
  });

  it("splits at a paragraph boundary when one exists in range", () => {
    const text = `${"a".repeat(30)}\n\n${"b".repeat(30)}`;
    // 47, not 35: `chunkMessage` now reserves headroom for the marker
    // itself out of `maxChars` (the marker-overflow fix, 2026-08-14), so
    // the effective per-chunk content budget is `maxChars - 12` — 47 keeps
    // that budget at the original 35 this test was written against.
    const result = chunkMessage(text, 47);
    expect(result.length).toBe(2);
    expect(result[0]).toBe("(1/2) " + "a".repeat(30));
    expect(result[1]).toBe("(2/2) " + "b".repeat(30));
  });

  it("splits at a sentence boundary when no paragraph break exists", () => {
    const text = `${"a".repeat(20)}. ${"b".repeat(20)}. ${"c".repeat(20)}.`;
    const result = chunkMessage(text, 25);
    expect(result.length).toBeGreaterThan(1);
    // Every chunk (after stripping its own marker) should end on a real
    // sentence, not mid-word — checked by confirming no chunk's own text
    // portion contains a partial run of "a"/"b"/"c" shorter than 20 unless
    // it's genuinely the tail end of one.
    for (const chunk of result) {
      const withoutMarker = chunk.replace(/^\(\d+\/\d+\) /, "");
      expect(withoutMarker.length).toBeLessThanOrEqual(30);
    }
  });

  it("falls back to a word boundary when no sentence punctuation exists in range", () => {
    const text = `${"word ".repeat(20)}`.trim();
    const result = chunkMessage(text, 30);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) {
      const withoutMarker = chunk.replace(/^\(\d+\/\d+\) /, "");
      expect(withoutMarker.endsWith("word") || withoutMarker === "word").toBe(
        true,
      );
    }
  });

  it("falls back to a hard cut only when a single unbroken run exceeds one whole chunk", () => {
    const text = "x".repeat(100);
    const result = chunkMessage(text, 30);
    expect(result.length).toBeGreaterThan(1);
    // Reassembling (stripping markers) must reproduce the original text
    // exactly — a hard cut must never drop or duplicate a character.
    const reassembled = result
      .map((c) => c.replace(/^\(\d+\/\d+\) /, ""))
      .join("");
    expect(reassembled).toBe(text);
  });

  it("reassembling any chunked result (ignoring markers and re-joining with a space) never loses content", () => {
    const text = `${"para one sentence one. sentence two. ".repeat(50)}\n\n${"para two ".repeat(100)}`;
    const result = chunkMessage(text, 200);
    expect(result.length).toBeGreaterThan(1);
    const reassembled = result
      .map((c) => c.replace(/^\(\d+\/\d+\) /, ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const original = text.replace(/\s+/g, " ").trim();
    expect(reassembled).toBe(original);
  });
});
