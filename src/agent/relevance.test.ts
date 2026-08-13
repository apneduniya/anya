import { describe, expect, it } from "vitest";
import { createLogger } from "../lib/logger.js";
import { createChatCooldown } from "./cooldown.js";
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
      cooldown: createChatCooldown(60_000),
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
      cooldown: createChatCooldown(60_000),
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
      cooldown: createChatCooldown(60_000),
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
      cooldown: createChatCooldown(60_000),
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
      cooldown: createChatCooldown(60_000),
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

  /**
   * The cooldown check used to read the map before the awaited classifier
   * call and write it after, and `handle-message.ts` dispatches every inbound
   * message as its own detached async body — so a burst in one chat had every
   * handler read the cooldown as clear, every one pay for a classifier call,
   * and every one trigger. Every existing test in this file awaits strictly
   * in sequence, which is exactly why none of them could observe it.
   */
  it("does not let concurrent evaluations in one chat all pass the cooldown", async () => {
    let classifyCalls = 0;
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        classifyCalls += 1;
        // Yield, the way a real API round trip does — this is the window the
        // other in-flight handlers used to slip through.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { score: 90, reason: "triggered" };
      },
    });

    const results = await Promise.all([
      gate.evaluate(fixedClock(0), log, "chat-1", "one"),
      gate.evaluate(fixedClock(0), log, "chat-1", "two"),
      gate.evaluate(fixedClock(0), log, "chat-1", "three"),
    ]);

    expect(classifyCalls).toBe(1);
    expect(results.filter((r) => r.triggered)).toHaveLength(1);
  });

  it("measures the cooldown window from after the classifier call, not before it", async () => {
    let now = 0;
    const movingClock = () => new Date(now);
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        // A slow classifier: 30s of the 60s window used to be eaten by the
        // round trip, because the window was stamped from a timestamp taken
        // before it.
        now += 30_000;
        return { score: 90, reason: "triggered" };
      },
    });

    const first = await gate.evaluate(movingClock, log, "chat-1", "hi");
    expect(first.triggered).toBe(true);

    // 59s after the call *returned*. Still inside the window.
    now += 29_000;
    const second = await gate.evaluate(movingClock, log, "chat-1", "hi again");
    expect(second.triggered).toBe(false);
    expect(second.reason).toBe("on cooldown");
  });
});
