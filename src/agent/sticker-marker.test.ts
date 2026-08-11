import { describe, expect, it } from "vitest";
import { STICKER_MOODS } from "./persona/stickers/manifest.js";
import {
  buildStickerInstruction,
  extractStickerMarker,
} from "./sticker-marker.js";

describe("extractStickerMarker", () => {
  it("returns the text unchanged and sticker: null when there's no marker", () => {
    const result = extractStickerMarker("Anya found three tasks.");
    expect(result).toEqual({ text: "Anya found three tasks.", sticker: null });
  });

  it("strips a valid marker and returns its mood", () => {
    const result = extractStickerMarker(
      "Anya found three tasks. [[sticker:excited]]",
    );
    expect(result.text).toBe("Anya found three tasks.");
    expect(result.sticker).toBe("excited");
  });

  it("is case-insensitive on the marker keyword itself", () => {
    const result = extractStickerMarker("done [[STICKER:calm]]");
    expect(result.sticker).toBe("calm");
    expect(result.text).toBe("done");
  });

  it("strips an invalid/hallucinated mood from the text but never sets sticker", () => {
    const result = extractStickerMarker("hello [[sticker:not_a_real_mood]]");
    expect(result.text).toBe("hello");
    expect(result.sticker).toBeNull();
  });

  it("keeps only the first valid marker when more than one appears, but strips both", () => {
    const result = extractStickerMarker(
      "[[sticker:excited]] some text [[sticker:calm]]",
    );
    expect(result.sticker).toBe("excited");
    expect(result.text).toBe("some text");
  });

  it("trims whitespace left behind after stripping", () => {
    const result = extractStickerMarker("hi there   [[sticker:content]]   ");
    expect(result.text).toBe("hi there");
  });

  it("handles a marker with no other text at all", () => {
    const result = extractStickerMarker("[[sticker:relaxed]]");
    expect(result.text).toBe("");
    expect(result.sticker).toBe("relaxed");
  });
});

describe("buildStickerInstruction", () => {
  it("lists every real mood from the manifest", () => {
    const instruction = buildStickerInstruction();
    for (const mood of STICKER_MOODS) {
      expect(instruction).toContain(mood);
    }
  });

  it("names the exact marker syntax", () => {
    expect(buildStickerInstruction()).toContain("[[sticker:mood]]");
  });
});
