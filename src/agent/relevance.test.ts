import { describe, expect, it } from "vitest";
import { createLogger } from "../lib/logger.js";
import { createRelevanceGate } from "./relevance.js";

const log = createLogger({ level: "silent", pretty: false });

function fixedClock(ms: number) {
  return () => new Date(ms);
}

describe("createRelevanceGate", () => {
  it("triggers when the classifier score meets the threshold", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 70,
      cooldownMs: 60_000,
      classify: async () => ({ score: 70, reason: "direct question" }),
    });

    const result = await gate.evaluate(fixedClock(0), log, "chat-1", "hi");
    expect(result).toEqual({
      triggered: true,
      score: 70,
      reason: "direct question",
    });
  });

  it("does not trigger when the classifier score is below the threshold", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 70,
      cooldownMs: 60_000,
      classify: async () => ({ score: 69, reason: "just chatting" }),
    });

    const result = await gate.evaluate(fixedClock(0), log, "chat-1", "hi");
    expect(result.triggered).toBe(false);
    expect(result.score).toBe(69);
  });

  it("skips the classifier call entirely while on cooldown after a trigger", async () => {
    let classifyCalls = 0;
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => {
        classifyCalls += 1;
        return { score: 90, reason: "triggered" };
      },
    });

    const first = await gate.evaluate(fixedClock(0), log, "chat-1", "hi");
    expect(first.triggered).toBe(true);
    expect(classifyCalls).toBe(1);

    // 30s later, still within the 60s cooldown — no classifier call at all.
    const second = await gate.evaluate(
      fixedClock(30_000),
      log,
      "chat-1",
      "hi again",
    );
    expect(second).toEqual({
      triggered: false,
      score: null,
      reason: "on cooldown",
    });
    expect(classifyCalls).toBe(1);
  });

  it("allows a new trigger once the cooldown window has passed", async () => {
    let classifyCalls = 0;
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => {
        classifyCalls += 1;
        return { score: 90, reason: "triggered" };
      },
    });

    await gate.evaluate(fixedClock(0), log, "chat-1", "hi");
    const afterCooldown = await gate.evaluate(
      fixedClock(60_001),
      log,
      "chat-1",
      "hi again",
    );
    expect(afterCooldown.triggered).toBe(true);
    expect(classifyCalls).toBe(2);
  });

  it("tracks cooldown per chat independently", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => ({ score: 90, reason: "triggered" }),
    });

    await gate.evaluate(fixedClock(0), log, "chat-1", "hi");
    const otherChat = await gate.evaluate(
      fixedClock(1_000),
      log,
      "chat-2",
      "hi",
    );
    expect(otherChat.triggered).toBe(true);
  });
});
