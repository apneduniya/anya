import { describe, expect, it } from "vitest";
import { dayKey, isStale, isValidTimezone, shift } from "./time.js";

const IST = "Asia/Kolkata";

describe("time", () => {
  it("buckets the day in the chapter zone, not UTC", () => {
    // 18:30 UTC on 13 Sep is already 14 Sep in IST (+05:30).
    const at = new Date("2026-09-13T18:35:00Z");
    expect(dayKey(at, IST)).toBe("2026-09-14");
    expect(dayKey(at, "UTC")).toBe("2026-09-13");
  });

  it("shifts by calendar days in the chapter zone", () => {
    const eventStart = new Date("2026-09-14T04:00:00Z"); // 09:30 IST
    expect(dayKey(shift(eventStart, IST, "-P7D"), IST)).toBe("2026-09-07");
  });

  it("treats an overdue checkpoint as stale past its window", () => {
    const scheduled = new Date("2026-09-13T09:00:00Z");
    const sixHours = 6 * 60 * 60 * 1000;
    expect(isStale(scheduled, new Date("2026-09-13T14:00:00Z"), sixHours)).toBe(
      false,
    );
    expect(isStale(scheduled, new Date("2026-09-16T09:00:00Z"), sixHours)).toBe(
      true,
    );
  });

  it("validates timezones", () => {
    expect(isValidTimezone(IST)).toBe(true);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
  });
});
