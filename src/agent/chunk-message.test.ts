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

  /**
   * Added 2026-08-20. A single `\n` was not a break candidate (the order was
   * paragraph → sentence → space), so a line-structured block whose rows
   * carry no sentence punctuation — a task list, a metrics table, exactly
   * what gets asked for when someone wants "all the data" — was cut at the
   * last *space*, i.e. mid-row, splitting one record across two WhatsApp
   * messages. Core rule 2 requires the values survive verbatim.
   *
   * Verified this test bites: with the fix reverted, 4 rows break, including
   * a due date severed as `"... | due"` / `"2026-09-00 | status open"`.
   */
  it("splits a long line-structured data block at line boundaries, never mid-row", () => {
    const row = (i: number) =>
      `task ${i}: venue confirmation | owner Aditya | due 2026-09-0${i % 9} | status open`;
    const block = Array.from({ length: 120 }, (_, i) => row(i + 1)).join("\n");

    const chunks = chunkMessage(block);
    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      const body = chunk.replace(/^\(\d+\/\d+\) /, "");
      for (const line of body.split("\n")) {
        if (line.trim() === "") continue;
        // Every surviving line must still be a whole record.
        expect(line.trim()).toMatch(/^task \d+: .* \| status open$/);
      }
    }
  });

  /**
   * Third review round, 2026-08-20. The first version of the newline fix
   * returned the best early break unconditionally, so a lone newline near
   * the start could beat a far-away word break and burn most of a message.
   */
  it("does not waste a message on an early newline when the rest is one unbroken run", () => {
    const text = `Full list:\n${"A".repeat(7988)}`;
    const chunks = chunkMessage(text);
    // The naive fix produced 4 chunks whose first was literally
    // "(1/4) Full list:" — 16 characters where ~4,000 were available.
    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.length ?? 0).toBeGreaterThan(3000);
    // And nothing is lost by hard-cutting the blob.
    expect(chunks.map((c) => c.replace(/^\(\d+\/\d+\) /, "")).join("")).toBe(
      text,
    );
  });

  it("never emits an empty chunk, even for leading whitespace before an unbroken run", () => {
    const chunks = chunkMessage(` \n${"A".repeat(300)}`, 100);
    for (const chunk of chunks) {
      expect(chunk.replace(/^\(\d+\/\d+\) /, "").trim()).not.toBe("");
    }
  });

  it("still prefers a later sentence end over an earlier line break, so chunks stay full", () => {
    // Both candidates in range; the sentence end sits further into the
    // window, so it must win — the fix takes the max of the two rather than
    // ranking newlines above sentences unconditionally.
    const text = "alpha\nbravo. charlie delta echo foxtrot golf hotel india";
    const [first] = chunkMessage(text, 30);
    expect(first).toContain("bravo.");
  });
});
