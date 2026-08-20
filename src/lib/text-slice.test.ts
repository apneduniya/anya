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
   * The property that actually matters, and the one the live test could not
   * prove: following the reported offsets reassembles the original exactly.
   * A regression reporting `start + maxChars` unclamped, or `end + 1`,
   * passes a "can I reach the last line" assertion while silently dropping
   * or duplicating content — so assert the bytes.
   */
  it("pages through a long text gaplessly, reassembling it byte for byte", () => {
    const original = marker(1_037); // deliberately not a multiple of the cap
    let reassembled = "";
    let offset = 0;
    for (let i = 0; i < 100; i += 1) {
      const out = sliceWithContinuation(original, offset, page);
      const noteAt = out.lastIndexOf("\n\n[showing characters ");
      const body = noteAt === -1 ? out : out.slice(0, noteAt);
      reassembled += body;
      if (noteAt === -1 || out.includes("this is the end of the page.")) break;
      const next = /of \d+\. \d+ left/.test(out) ? offset + body.length : -1;
      expect(next).toBeGreaterThan(offset);
      // The reported offset and the actual body length must agree — this is
      // the assertion that catches an off-by-one in the note itself.
      expect(out).toContain(
        `characters ${offset}-${offset + body.length} of ${original.length}`,
      );
      offset = next;
    }
    expect(reassembled).toBe(original);
  });
});
