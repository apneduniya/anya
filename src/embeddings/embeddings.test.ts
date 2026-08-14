import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "./fake/index.js";
import { EMBEDDING_DIMENSIONS } from "./types.js";

describe("createFakeEmbedder", () => {
  it("returns a vector of exactly the configured dimension", async () => {
    const v = await createFakeEmbedder().embed("Priya is vegetarian");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("is deterministic — the same text embeds identically", async () => {
    const e = createFakeEmbedder();
    expect(await e.embed("same input")).toEqual(await e.embed("same input"));
  });

  it("distinguishes different text", async () => {
    const e = createFakeEmbedder();
    expect(await e.embed("vegetarian")).not.toEqual(await e.embed("venue"));
  });

  it("returns null rather than a zero vector when embedding is unavailable", async () => {
    // The distinction matters: a zero vector ranks every row as equally
    // similar, which is worse than having no signal at all. `null` tells the
    // caller to drop the term and fall back (ADR 0014).
    expect(
      await createFakeEmbedder({ failing: true }).embed("anything"),
    ).toBeNull();
  });

  it("returns a unit vector, so ranking is by direction not length", async () => {
    const v = await createFakeEmbedder().embed(
      "a much longer piece of text than the other one",
    );
    const norm = Math.sqrt((v ?? []).reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  it("handles empty text without dividing by zero", async () => {
    const v = await createFakeEmbedder().embed("");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v?.every((x) => x === 0)).toBe(true);
  });
});
