import { describe, expect, it } from "vitest";
import { createLogger } from "../lib/logger.js";
import { createChatCooldown } from "./cooldown.js";
import { createReplyDirectednessGate } from "./reply-directedness.js";

const log = createLogger({ level: "silent", pretty: false });

function fixedClock(ms: number) {
  return () => new Date(ms);
}

const input = {
  anyaMessageText: "3 tasks are still open: venue, speakers, swag.",
  replyText: "which one is closest to done?",
};

describe("createReplyDirectednessGate", () => {
  it("triggers when the classifier score meets the threshold", async () => {
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 65,
      cooldown: createChatCooldown(60_000),
      classify: async () => ({ score: 80, reason: "direct follow-up" }),
    });

    const result = await gate.evaluate(fixedClock(0), log, "chat-1", input);
    expect(result).toEqual({
      triggered: true,
      score: 80,
      reason: "direct follow-up",
    });
  });

  it("does not trigger when the classifier score is below the threshold", async () => {
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 65,
      cooldown: createChatCooldown(60_000),
      classify: async () => ({
        score: 20,
        reason: "addressed to a different person",
      }),
    });

    const result = await gate.evaluate(fixedClock(0), log, "chat-1", input);
    expect(result.triggered).toBe(false);
    expect(result.score).toBe(20);
  });

  it("skips the classifier call entirely while on cooldown after a trigger", async () => {
    let classifyCalls = 0;
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        classifyCalls += 1;
        return { score: 90, reason: "triggered" };
      },
    });

    const first = await gate.evaluate(fixedClock(0), log, "chat-1", input);
    expect(first.triggered).toBe(true);
    expect(classifyCalls).toBe(1);

    // 30s later, still within the 60s cooldown — no classifier call at all.
    const second = await gate.evaluate(
      fixedClock(30_000),
      log,
      "chat-1",
      input,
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
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        classifyCalls += 1;
        return { score: 90, reason: "triggered" };
      },
    });

    await gate.evaluate(fixedClock(0), log, "chat-1", input);
    const afterCooldown = await gate.evaluate(
      fixedClock(60_001),
      log,
      "chat-1",
      input,
    );
    expect(afterCooldown.triggered).toBe(true);
    expect(classifyCalls).toBe(2);
  });

  it("tracks cooldown per chat independently", async () => {
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => ({ score: 90, reason: "triggered" }),
    });

    await gate.evaluate(fixedClock(0), log, "chat-1", input);
    const otherChat = await gate.evaluate(
      fixedClock(1_000),
      log,
      "chat-2",
      input,
    );
    expect(otherChat.triggered).toBe(true);
  });

  /**
   * Same race `relevance.test.ts`'s own equivalent test documents: the
   * cooldown check used to read the map before the awaited classifier call
   * and write it after, so a burst in one chat had every handler read the
   * cooldown as clear, every one pay for a classifier call, and every one
   * trigger.
   */
  it("does not let concurrent evaluations in one chat all pass the cooldown", async () => {
    let classifyCalls = 0;
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        classifyCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { score: 90, reason: "triggered" };
      },
    });

    const results = await Promise.all([
      gate.evaluate(fixedClock(0), log, "chat-1", input),
      gate.evaluate(fixedClock(0), log, "chat-1", input),
      gate.evaluate(fixedClock(0), log, "chat-1", input),
    ]);

    expect(classifyCalls).toBe(1);
    expect(results.filter((r) => r.triggered)).toHaveLength(1);
  });

  it("measures the cooldown window from after the classifier call, not before it", async () => {
    let now = 0;
    const movingClock = () => new Date(now);
    const gate = createReplyDirectednessGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
      classify: async () => {
        now += 30_000;
        return { score: 90, reason: "triggered" };
      },
    });

    const first = await gate.evaluate(movingClock, log, "chat-1", input);
    expect(first.triggered).toBe(true);

    // 59s after the call *returned*. Still inside the window.
    now += 29_000;
    const second = await gate.evaluate(movingClock, log, "chat-1", input);
    expect(second.triggered).toBe(false);
    expect(second.reason).toBe("on cooldown");
  });
});
