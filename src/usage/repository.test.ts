import { describe, expect, it } from "vitest";
import { startOfMonthInTimezone } from "./repository.js";

describe("startOfMonthInTimezone", () => {
  it("Asia/Kolkata (UTC+5:30, no DST): mid-month instant resolves to the 1st at 00:00 IST, i.e. 18:30 UTC the previous day", () => {
    const now = new Date("2026-08-14T10:00:00Z");
    const result = startOfMonthInTimezone(now, "Asia/Kolkata");
    expect(result.toISOString()).toBe("2026-07-31T18:30:00.000Z");
  });

  it("America/New_York (UTC-4 in August, DST active): resolves to the 1st at 00:00 EDT, i.e. 04:00 UTC", () => {
    const now = new Date("2026-08-14T10:00:00Z");
    const result = startOfMonthInTimezone(now, "America/New_York");
    expect(result.toISOString()).toBe("2026-08-01T04:00:00.000Z");
  });

  it("a UTC instant just before local midnight on the 1st still resolves to that same month's start", () => {
    // 2026-08-01T00:00:00 IST is 2026-07-31T18:30:00Z. One minute after that
    // instant should already read as August in Kolkata.
    const now = new Date("2026-07-31T18:31:00Z");
    const result = startOfMonthInTimezone(now, "Asia/Kolkata");
    expect(result.toISOString()).toBe("2026-07-31T18:30:00.000Z");
  });
});
