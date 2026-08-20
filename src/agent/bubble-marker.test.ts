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
      // Was `"keep   together"` (three spaces) until 2026-08-20 — the gap a
      // stripped marker leaves is now collapsed (`collapseResidualGaps`), so
      // a reader sees a normal sentence instead of the seam where a marker
      // used to be. The old expectation pinned that artifact as correct.
      expect(bubbles).toEqual(["keep together", "after"]);
    });

    it("keeps every word after an unclosed [[together]] — without leaking the marker itself", () => {
      const bubbles = extractBubbleMarkers(
        "before\n[[together]]never closed\nstill here",
      );
      // The original intent of this test — don't swallow trailing content —
      // was right and is unchanged.
      expect(bubbles.join("\n")).toContain("before");
      expect(bubbles.join("\n")).toContain("never closed");
      expect(bubbles.join("\n")).toContain("still here");
      // But it used to *assert* `.toContain("[[together]]")`, pinning a real
      // marker leak as intended behaviour (corrected 2026-08-20, code
      // review). No `[[...]]` marker may ever reach a sent WhatsApp message;
      // degrading a malformed marker means dropping the marker and keeping
      // the words, not shipping the marker to the room.
      expect(bubbles.join("\n")).not.toContain("[[together]]");
      expect(bubbles.join("\n")).not.toContain("[[/together]]");
    });

    it("is case-insensitive, matching [[break]]'s own behaviour", () => {
      expect(extractBubbleMarkers("[[TOGETHER]]a\nb[[/TOGETHER]]")).toEqual([
        "a\nb",
      ]);
    });
  });

  /**
   * Four CONFIRMED bugs found in code review, 2026-08-20, all reproduced
   * against the real function before being fixed. Every one of them either
   * corrupted message content or leaked a raw marker into a sent WhatsApp
   * message, and none was caught by the suite as it stood.
   */
  describe("regressions from the 2026-08-20 review", () => {
    // `toLowerCase()` is not length-preserving in JS: "İ".length === 1 but
    // "İ".toLowerCase().length === 2. Offsets were found in a lowered copy
    // and applied to the original, desynchronising every later slice.
    it("does not desync offsets when a character lowercases to a different length", () => {
      expect(
        extractBubbleMarkers(
          "İstanbul [[together]]221B Baker St\nLondon[[/together]] done",
        ),
      ).toEqual(["İstanbul 221B Baker St\nLondon done"]);
    });

    it("stays correct with several such characters, where content was previously destroyed", () => {
      // Previously returned ["İİ [[B[[one"] — content gone, "[[" leaked.
      const bubbles = extractBubbleMarkers(
        "İİ [[together]]A\nB[[/together]] done",
      );
      expect(bubbles).toEqual(["İİ A\nB done"]);
      expect(bubbles.join("\n")).not.toContain("[[");
    });

    it("never leaks a marker from a nested [[together]], and keeps all three fragments", () => {
      // Strengthened 2026-08-20 (review of this very test block): it used to
      // assert only that `a` and `c` survived, never `b` — so it would still
      // have passed if the inner fragment were dropped entirely. `toEqual`
      // now pins the whole result, which is what actually rules that out.
      expect(
        extractBubbleMarkers(
          "[[together]]a[[together]]b[[/together]]c[[/together]]",
        ),
      ).toEqual(["abc"]);
    });

    // The placeholder is an internal token injected mid-text and restored
    // with a *global* replace, so arriving text containing one collided with
    // it — silently deleting content, or duplicating unrelated content into
    // a position it was never written in. Reachable by Anya quoting a group
    // member or an archive-search result verbatim.
    it("does not duplicate content when the input already contains the internal placeholder", () => {
      const bubbles = extractBubbleMarkers(
        "@@BUBBLE_TOGETHER_0@@ and [[together]]SECRET[[/together]]",
      );
      // Previously ["SECRET and SECRET"] — real content copied into a second
      // position. Exactly one occurrence is the whole point of this test.
      expect(bubbles.join("\n").match(/SECRET/g)).toHaveLength(1);
      expect(bubbles.join("\n")).not.toContain("BUBBLE_TOGETHER");
    });

    /**
     * Added 2026-08-20, second review round — of the sanitization fix itself.
     * The single-pass `.replace()` that fix originally used could *re-form* a
     * valid placeholder out of the debris either side of the one it removed
     * (`String.replace` never rescans its own output), so the duplication bug
     * it claimed to close was still live behind an adjacent-token shape. The
     * test above passed anyway, because it only used a non-adjacent one —
     * which is precisely why these exist.
     */
    it("cannot be bypassed by placeholder debris that re-forms a valid placeholder", () => {
      const bubbles = extractBubbleMarkers(
        "@@BUBB@@BUBBLE_TOGETHER_9@@LE_TOGETHER_0@@ [[together]]SECRET[[/together]]",
      );
      // Single-pass sanitization returned ["SECRET SECRET"] here.
      expect(bubbles.join("\n").match(/SECRET/g)).toHaveLength(1);
      expect(bubbles.join("\n")).not.toContain("BUBBLE_TOGETHER");
    });

    it("does not relocate content across spans when debris re-forms a placeholder", () => {
      const bubbles = extractBubbleMarkers(
        "@@BUBB@@BUBBLE_TOGETHER_0@@LE_TOGETHER_1@@ x [[together]]P0[[/together]] [[together]]P1-SECRET[[/together]]",
      );
      // Single-pass returned ["P1-SECRET x P0 P1-SECRET"] — the second span's
      // content pasted in ahead of text it was never written near.
      expect(bubbles).toEqual(["x P0 P1-SECRET"]);
    });

    /**
     * Third review round, 2026-08-20. The seam-tidy started life as a global
     * `[ \t]{2,}` collapse that ran on every restored piece whether or not
     * anything had been stripped from it — so it reflowed data it had no
     * business touching, and hit hardest exactly the payload the persona
     * tells the model to wrap in `[[together]]`.
     */
    it("preserves column alignment inside [[together]] with no marker to strip", () => {
      const bubbles = extractBubbleMarkers(
        "[[together]]*Venue*     | Aditya  | 2026-09-01 | open\n*Swag*      | Sara    | 2026-09-05 | open[[/together]]",
      );
      // The global collapse returned "*Venue* | Aditya | ..." — alignment gone.
      expect(bubbles[0]).toContain("*Venue*     | Aditya  |");
      expect(bubbles[0]).toContain("*Swag*      | Sara    |");
    });

    it("preserves indentation inside [[together]]", () => {
      expect(
        extractBubbleMarkers(
          "[[together]]function f() {\n    return 1;\n}[[/together]]",
        ),
      ).toEqual(["function f() {\n    return 1;\n}"]);
    });

    it("leaves double spaces alone in ordinary prose that had no marker", () => {
      expect(extractBubbleMarkers("Done.  Next: 1,200  attendees")).toEqual([
        "Done.  Next: 1,200  attendees",
      ]);
    });

    it("tidies the gap a stripped marker leaves, rather than shipping a double space", () => {
      expect(
        extractBubbleMarkers("someone typed [[together]] in chat"),
      ).toEqual(["someone typed in chat"]);
    });

    it("keeps surrounding words when a stray placeholder-shaped token is dropped", () => {
      const bubbles = extractBubbleMarkers("weird @@BUBBLE_TOGETHER_0@@ text");
      expect(bubbles.join("\n")).toContain("weird");
      expect(bubbles.join("\n")).toContain("text");
      expect(bubbles.join("\n")).not.toContain("BUBBLE_TOGETHER");
    });

    // Now that every newline is a bubble boundary, overflow merging is the
    // common path rather than a rare one — and a space-join reflowed
    // structured, verbatim content (a task list, a metrics table) into one
    // run-together line. Core rule 2 requires that data survive verbatim.
    it("merges overflow with newlines, preserving line structure in the last bubble", () => {
      expect(extractBubbleMarkers("1\n2\n3\n4\n5\n6\n7")).toEqual([
        "1",
        "2",
        "3",
        "4\n5\n6\n7",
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
