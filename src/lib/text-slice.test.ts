import { describe, expect, it } from "vitest";
import { sliceWithContinuation } from "./text-slice.js";

/**
 * `sliceWithContinuation` is a pure function whose whole job is boundary
 * arithmetic, and it was previously exercised only through a live test
 * needing a real Chromium binary and ~40 seconds — the tier most likely to
 * be skipped. These cost nothing and cover the cases that actually break.
 */
const page: Parameters<typeof sliceWithContinuation>[2] = {
  maxChars: 100,
  noun: "page",
  continueAdvice: (next) => `call read_page again with fromChar: ${next}`,
};

/** Distinct characters at every index, so a gap or an overlap is visible. */
function marker(length: number): string {
  return Array.from({ length }, (_, i) =>
    String.fromCodePoint(33 + (i % 90)),
  ).join("");
}

describe("sliceWithContinuation", () => {
  it("returns short text completely bare — no note on the common case", () => {
    expect(sliceWithContinuation("hello", 0, page)).toBe("hello");
  });

  it("returns text exactly at the cap bare, with nothing left to fetch", () => {
    const text = marker(100);
    expect(sliceWithContinuation(text, 0, page)).toBe(text);
  });

  it("notes the true total and the continuation offset one character over the cap", () => {
    const out = sliceWithContinuation(marker(101), 0, page);
    expect(out).toContain("[showing characters 0-100 of 101. 1 left —");
    expect(out).toContain("fromChar: 100");
  });

  it("reports the last slice as the end rather than offering a next one", () => {
    const out = sliceWithContinuation(marker(101), 100, page);
    expect(out).toContain(
      "[showing characters 100-101 of 101 — this is the end of the page.]",
    );
    expect(out).not.toContain("fromChar:");
  });

  it("still describes itself when short text is read from a non-zero offset", () => {
    // The early bare return is deliberately conditional on start === 0; a
    // mid-document read of a short page still needs its own bearings.
    const out = sliceWithContinuation(marker(50), 20, page);
    expect(out).toContain(
      "[showing characters 20-50 of 50 — this is the end of the page.]",
    );
  });

  it("clamps an offset past the end so a paging loop terminates instead of failing", () => {
    const out = sliceWithContinuation(marker(50), 500, page);
    expect(out).toContain(
      "[showing characters 50-50 of 50 — this is the end of the page.]",
    );
  });

  it("clamps a negative offset to the start", () => {
    const out = sliceWithContinuation(marker(150), -10, page);
    expect(out).toContain("[showing characters 0-100 of 150");
  });

  it("handles empty text without a note", () => {
    expect(sliceWithContinuation("", 0, page)).toBe("");
  });

  /**
   * The property that actually matters: a reader that follows *the offset the
   * note advertises* — which is all a model has — reassembles the original
   * exactly.
   *
   * The distinction is the whole point, and an earlier version of this test
   * got it wrong: it computed the next offset as `offset + body.length`, from
   * the measured slice, rather than parsing the `fromChar:` value out of the
   * note. That version never read the advertised offset at all, so a
   * regression advertising `end + 1` — a one-character gap per slice, real
   * data loss — passed it unchanged. Review caught that; it is recorded here
   * because the same shortcut is the natural way to write this test.
   */
  it("pages through a long text gaplessly using only the advertised offsets", () => {
    const original = marker(1_037); // deliberately not a multiple of the cap
    let reassembled = "";
    let offset = 0;
    let sawEnd = false;
    for (let i = 0; i < 100; i += 1) {
      const out = sliceWithContinuation(original, offset, page);
      const noteAt = out.lastIndexOf("\n\n[showing characters ");
      const body = noteAt === -1 ? out : out.slice(0, noteAt);
      reassembled += body;
      // The advertised range must match the slice actually handed over —
      // checked on every slice including the last, which is why this runs
      // before the loop can break.
      if (noteAt !== -1) {
        expect(out).toContain(
          `characters ${offset}-${offset + body.length} of ${original.length}`,
        );
      }
      if (noteAt === -1 || out.includes("this is the end of the page.")) {
        sawEnd = noteAt !== -1;
        break;
      }
      // Parsed, never computed: this is the number a model would pass back.
      const advertised = /call read_page again with fromChar: (\d+)/.exec(out);
      if (!advertised?.[1]) {
        throw new Error(
          `slice advertised no continuation offset: ${out.slice(-120)}`,
        );
      }
      const next = Number(advertised[1]);
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(sawEnd).toBe(true);
    expect(reassembled).toBe(original);
  });
});
