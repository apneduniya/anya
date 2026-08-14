import { describe, expect, it } from "vitest";
import { computeTranscriptionCostUsd } from "./pricing.js";

describe("computeTranscriptionCostUsd", () => {
  it("computes cost from real seconds and a real per-minute rate", () => {
    // 120 seconds at $0.006/min = 2 minutes * $0.006 = $0.012
    expect(computeTranscriptionCostUsd(120, 0.006)).toBeCloseTo(0.012, 10);
  });

  it("handles a sub-minute duration proportionally, not rounded to a whole minute", () => {
    // 30 seconds at $0.006/min = 0.5 * $0.006 = $0.003
    expect(computeTranscriptionCostUsd(30, 0.006)).toBeCloseTo(0.003, 10);
  });

  it("returns 0 for a zero-second duration", () => {
    expect(computeTranscriptionCostUsd(0, 0.006)).toBe(0);
  });
});
