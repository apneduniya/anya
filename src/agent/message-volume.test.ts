import { describe, expect, it } from "vitest";
import { createMessageVolumeTracker } from "./message-volume.js";

function fixedClock(ms: number) {
  return () => new Date(ms);
}

describe("createMessageVolumeTracker", () => {
  it("counts 1 for the first message in a chat", () => {
    const tracker = createMessageVolumeTracker(60_000);
    expect(tracker.recordAndCount(fixedClock(0), "chat-1")).toBe(1);
  });

  it("accumulates within the window", () => {
    const tracker = createMessageVolumeTracker(60_000);
    tracker.recordAndCount(fixedClock(0), "chat-1");
    tracker.recordAndCount(fixedClock(10_000), "chat-1");
    expect(tracker.recordAndCount(fixedClock(20_000), "chat-1")).toBe(3);
  });

  it("drops messages that have fallen outside the window", () => {
    const tracker = createMessageVolumeTracker(60_000);
    tracker.recordAndCount(fixedClock(0), "chat-1");
    tracker.recordAndCount(fixedClock(10_000), "chat-1");
    // 65s later — the message at t=0 is now outside the 60s window, but the
    // one at t=10_000 is still comfortably inside it.
    expect(tracker.recordAndCount(fixedClock(65_000), "chat-1")).toBe(2);
  });

  it("tracks each chat independently", () => {
    const tracker = createMessageVolumeTracker(60_000);
    tracker.recordAndCount(fixedClock(0), "chat-1");
    tracker.recordAndCount(fixedClock(0), "chat-1");
    expect(tracker.recordAndCount(fixedClock(0), "chat-2")).toBe(1);
  });
});
