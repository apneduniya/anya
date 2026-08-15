import { describe, expect, it } from "vitest";
import {
  MAX_BUBBLES_PER_TURN,
  extractBubbleMarkers,
} from "./bubble-marker.js";

describe("extractBubbleMarkers", () => {
  it("leaves an ordinary reply untouched, as a single bubble", () => {
    expect(extractBubbleMarkers("Anya found three tasks.")).toEqual([
      "Anya found three tasks.",
    ]);
  });

  it("splits on a single marker into two bubbles", () => {
    expect(
      extractBubbleMarkers("First thought. [[break]] Second thought."),
    ).toEqual(["First thought.", "Second thought."]);
  });

  it("splits on multiple markers into several bubbles, in order", () => {
    expect(
      extractBubbleMarkers("One. [[break]] Two. [[break]] Three."),
    ).toEqual(["One.", "Two.", "Three."]);
  });

  it("is case-insensitive, because the model's casing is not a contract", () => {
    expect(extractBubbleMarkers("one [[BREAK]] two")).toEqual(["one", "two"]);
  });

  it("collapses consecutive markers rather than producing an empty bubble", () => {
    expect(extractBubbleMarkers("one [[break]][[break]] two")).toEqual([
      "one",
      "two",
    ]);
  });

  it("drops a marker at the very start or end without producing an empty bubble", () => {
    expect(extractBubbleMarkers("[[break]] only thing said")).toEqual([
      "only thing said",
    ]);
    expect(extractBubbleMarkers("only thing said [[break]]")).toEqual([
      "only thing said",
    ]);
  });

  it("falls back to the stripped, trimmed whole text when nothing survives splitting", () => {
    expect(extractBubbleMarkers("[[break]]")).toEqual([""]);
    expect(extractBubbleMarkers("   [[break]]   [[break]]   ")).toEqual([""]);
  });

  it("never leaves a marker visible in any bubble", () => {
    const bubbles = extractBubbleMarkers("a [[break]] b [[break]] c");
    for (const bubble of bubbles) expect(bubble).not.toContain("[[");
  });

  it("ignores anything that only looks like the marker", () => {
    for (const near of ["[[break:now]]", "[break]", "[[ break ]]"]) {
      const bubbles = extractBubbleMarkers(`text ${near}`);
      expect(bubbles).toEqual([`text ${near}`]);
    }
  });

  it(`caps at MAX_BUBBLES_PER_TURN (${MAX_BUBBLES_PER_TURN}), merging excess trailing content rather than dropping it`, () => {
    const parts = ["one", "two", "three", "four", "five", "six"];
    const result = extractBubbleMarkers(parts.join(" [[break]] "));
    expect(result).toHaveLength(MAX_BUBBLES_PER_TURN);
    expect(result.slice(0, MAX_BUBBLES_PER_TURN - 1)).toEqual(
      parts.slice(0, MAX_BUBBLES_PER_TURN - 1),
    );
    // Nothing lost — the overflow bubble contains every remaining part.
    const overflow = result[MAX_BUBBLES_PER_TURN - 1] ?? "";
    for (const part of parts.slice(MAX_BUBBLES_PER_TURN - 1)) {
      expect(overflow).toContain(part);
    }
  });

  it("does not merge anything when the count is exactly at the cap", () => {
    const parts = Array.from(
      { length: MAX_BUBBLES_PER_TURN },
      (_, i) => `part${i}`,
    );
    expect(extractBubbleMarkers(parts.join(" [[break]] "))).toEqual(parts);
  });
});
