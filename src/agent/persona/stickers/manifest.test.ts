import { access } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isStickerMood, STICKER_MANIFEST, STICKER_MOODS } from "./manifest.js";

describe("STICKER_MANIFEST", () => {
  it("has at least one entry, and every entry has a non-empty description", () => {
    expect(STICKER_MOODS.length).toBeGreaterThan(0);
    for (const mood of STICKER_MOODS) {
      expect(STICKER_MANIFEST[mood]?.description.length).toBeGreaterThan(0);
    }
  });

  it("every entry's path resolves to a real file on disk", async () => {
    for (const mood of STICKER_MOODS) {
      const path = STICKER_MANIFEST[mood]?.path;
      expect(path).toBeDefined();
      await expect(access(path as string)).resolves.toBeUndefined();
    }
  });

  it("every path ends in .webp", () => {
    for (const mood of STICKER_MOODS) {
      expect(STICKER_MANIFEST[mood]?.path.endsWith(".webp")).toBe(true);
    }
  });
});

describe("isStickerMood", () => {
  it("accepts every real mood key", () => {
    for (const mood of STICKER_MOODS) {
      expect(isStickerMood(mood)).toBe(true);
    }
  });

  it("rejects an unknown mood, never throws", () => {
    expect(isStickerMood("not-a-real-mood")).toBe(false);
    expect(isStickerMood("")).toBe(false);
  });
});
