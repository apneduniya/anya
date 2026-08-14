import { describe, expect, it } from "vitest";
import { usageWarningLine, type UsageCapCheck } from "./cap.js";

describe("usageWarningLine", () => {
  it("returns null when not warning", () => {
    const check: UsageCapCheck = {
      blocked: false,
      warn: false,
      spentUsd: 1,
      capUsd: 100,
    };
    expect(usageWarningLine(check)).toBeNull();
  });

  it("returns null when the cap is unconfigured, even if warn is somehow true", () => {
    const check: UsageCapCheck = {
      blocked: false,
      warn: true,
      spentUsd: 1,
      capUsd: null,
    };
    expect(usageWarningLine(check)).toBeNull();
  });

  it("warns without blocking language when under the cap but over the threshold", () => {
    const check: UsageCapCheck = {
      blocked: false,
      warn: true,
      spentUsd: 82.5,
      capUsd: 100,
    };
    const line = usageWarningLine(check);
    expect(line).toContain("$82.50");
    expect(line).toContain("$100.00");
    expect(line).not.toContain("paused");
  });

  it("uses blocking language once the cap itself is reached", () => {
    const check: UsageCapCheck = {
      blocked: true,
      warn: true,
      spentUsd: 101.2,
      capUsd: 100,
    };
    const line = usageWarningLine(check);
    expect(line).toContain("paused");
    expect(line).toContain("$101.20");
  });
});
