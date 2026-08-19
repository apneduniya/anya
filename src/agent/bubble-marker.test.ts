import { describe, expect, it } from "vitest";
import { MAX_BUBBLES_PER_TURN, extractBubbleMarkers } from "./bubble-marker.js";

describe("extractBubbleMarkers", () => {
  it("leaves an ordinary single-line reply untouched, as a single bubble", () => {
    expect(extractBubbleMarkers("Anya found three tasks.")).toEqual([
      "Anya found three tasks.",
    ]);
  });

  it("splits on a bare newline into two bubbles — the new default", () => {
    expect(extractBubbleMarkers("First thought.\nSecond thought.")).toEqual([
      "First thought.",
      "Second thought.",
    ]);
  });

  it("splits on several newlines into several bubbles, in order", () => {
    expect(extractBubbleMarkers("One.\nTwo.\nThree.")).toEqual([
      "One.",
      "Two.",
      "Three.",
    ]);
  });

  it("collapses a blank-line paragraph break into a single boundary, not an empty bubble", () => {
    expect(extractBubbleMarkers("One.\n\nTwo.")).toEqual(["One.", "Two."]);
  });

  it("trims surrounding whitespace on each line", () => {
    expect(extractBubbleMarkers("  one  \n  two  ")).toEqual(["one", "two"]);
  });

  it("uses only plain ASCII internally, never a control character, in any bubble", () => {
    // Regression: the original placeholder delimiter was a literal NUL
    // byte, which made the source file itself binary to git/GitHub and,
    // had it ever reached a real reply, would have failed to even record
    // in messages.body (a plain Postgres text column rejects embedded
    // NULs). Checked by numeric code point, never a regex character
    // class or range, since typing a control-character range directly
    // is exactly the mistake that caused the original bug.
    const bubbles = extractBubbleMarkers(
      "before\n[[together]]kept whole[[/together]]\nafter",
    );
    const SPACE_CODE_POINT = 32;
    for (const bubble of bubbles) {
      for (let i = 0; i < bubble.length; i++) {
        expect(bubble.charCodeAt(i)).toBeGreaterThanOrEqual(SPACE_CODE_POINT);
      }
    }
  });

  describe("legacy [[break]] marker (kept for backward compatibility)", () => {
    it("still splits on a single marker, normalized to a newline boundary", () => {
      expect(
        extractBubbleMarkers("First thought. [[break]] Second thought."),
      ).toEqual(["First thought.", "Second thought."]);
    });

    it("is case-insensitive, because the model's casing is not a contract", () => {
      expect(extractBubbleMarkers("one [[BREAK]] two")).toEqual(["one", "two"]);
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
  });

  describe("[[together]]...[[/together]] escape hatch", () => {
    it("keeps a wrapped multi-line span as a single atomic bubble", () => {
      expect(
        extractBubbleMarkers(
          "Here's the list:\n[[together]]venue: booked\nspeakers: 3\nswag: pending[[/together]]",
        ),
      ).toEqual([
        "Here's the list:",
        "venue: booked\nspeakers: 3\nswag: pending",
      ]);
    });

    it("restores a together span that shares a line with other prose, not just when it's alone", () => {
      // Regression: the original restore step was anchored to the *entire*
      // trimmed split-piece, so a together-span sharing a line with other
      // text failed to restore and leaked the raw placeholder.
      expect(
        extractBubbleMarkers(
          "The venue is [[together]]still pending confirmation\nas of today[[/together]] so don't book flights yet.",
        ),
      ).toEqual([
        "The venue is still pending confirmation\nas of today so don't book flights yet.",
      ]);
    });

    it("restores two together spans on the same line", () => {
      expect(
        extractBubbleMarkers(
          "[[together]]a\nb[[/together]] and [[together]]c\nd[[/together]]",
        ),
      ).toEqual(["a\nb and c\nd"]);
    });

    it("never leaves the together tags, or the internal placeholder, visible in any bubble", () => {
      const bubbles = extractBubbleMarkers(
        "before\n[[together]]kept whole[[/together]]\nafter",
      );
      for (const bubble of bubbles) {
        expect(bubble).not.toContain("[[together]]");
        expect(bubble).not.toContain("[[/together]]");
        expect(bubble).not.toContain("BUBBLE_TOGETHER");
      }
    });

    it("strips the tags but keeps the content when nothing else survives splitting", () => {
      expect(
        extractBubbleMarkers("[[together]]only thing said[[/together]]"),
      ).toEqual(["only thing said"]);
    });

    it("strips a legacy [[break]] marker nested inside a together span instead of leaking it", () => {
      // Regression: [[break]] normalization ran only on the *outer* text,
      // after together-content had already been pulled out and stored
      // untouched — a nested marker was never stripped, and reappeared
      // verbatim once the placeholder was restored.
      const bubbles = extractBubbleMarkers(
        "[[together]]keep [[break]] together[[/together]]\nafter",
      );
      for (const bubble of bubbles) expect(bubble).not.toContain("[[break]]");
      expect(bubbles).toEqual(["keep   together", "after"]);
    });

    it("leaves an unclosed [[together]] as literal text rather than swallowing everything after it", () => {
      const bubbles = extractBubbleMarkers(
        "before\n[[together]]never closed\nstill here",
      );
      expect(bubbles.join("\n")).toContain("[[together]]");
      expect(bubbles.join("\n")).toContain("still here");
    });

    it("is case-insensitive, matching [[break]]'s own behaviour", () => {
      expect(extractBubbleMarkers("[[TOGETHER]]a\nb[[/TOGETHER]]")).toEqual([
        "a\nb",
      ]);
    });
  });

  it("falls back to the stripped, trimmed whole text when nothing survives splitting", () => {
    expect(extractBubbleMarkers("[[break]]")).toEqual([""]);
    expect(extractBubbleMarkers("   [[break]]   \n   [[break]]   ")).toEqual([
      "",
    ]);
  });

  it(`caps at MAX_BUBBLES_PER_TURN (${MAX_BUBBLES_PER_TURN}), merging excess trailing content rather than dropping it`, () => {
    const parts = ["one", "two", "three", "four", "five", "six"];
    const result = extractBubbleMarkers(parts.join("\n"));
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
    expect(extractBubbleMarkers(parts.join("\n"))).toEqual(parts);
  });

  it("stays fast against many consecutive unclosed [[together]] opens (regression: quadratic backtracking)", () => {
    const pathological = "[[together]]".repeat(20_000);
    const start = performance.now();
    extractBubbleMarkers(pathological);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
