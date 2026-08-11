import { describe, expect, it } from "vitest";
import type { Config } from "../config/index.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import {
  buildGroupTriggerSetup,
  createNameKeywordRule,
  createRelevanceClassifierRule,
  evaluateTriggers,
  mentionOrCommandRule,
  type TriggerRule,
} from "./triggers.js";
import { createRelevanceGate } from "./relevance.js";

const log = createLogger({ level: "silent", pretty: false });
const clock = () => new Date(0);

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "msg-1",
    chatId: toJid("999@g.us"),
    senderJid: toJid("919000000000@s.whatsapp.net"),
    senderName: "Someone",
    isGroup: true,
    kind: "text",
    text: "hello",
    image: null,
    isMentioned: false,
    isCommand: false,
    sentAt: new Date(),
    raw: {},
    ...overrides,
  };
}

describe("evaluateTriggers", () => {
  it("returns triggered: false, rule: 'none' when no rule has an opinion", async () => {
    const rules: TriggerRule[] = [async () => null, async () => null];
    const result = await evaluateTriggers(rules, {
      message: message(),
      recentMessageCount: 1,
    });
    expect(result).toEqual({ triggered: false, rule: "none" });
  });

  it("stops at the first rule that returns a verdict", async () => {
    let secondRuleCalled = false;
    const rules: TriggerRule[] = [
      async () => ({ triggered: true, rule: "first" }),
      async () => {
        secondRuleCalled = true;
        return null;
      },
    ];
    const result = await evaluateTriggers(rules, {
      message: message(),
      recentMessageCount: 1,
    });
    expect(result.rule).toBe("first");
    expect(secondRuleCalled).toBe(false);
  });
});

describe("mentionOrCommandRule", () => {
  it("triggers on an explicit mention", async () => {
    const verdict = await mentionOrCommandRule({
      message: message({ isMentioned: true }),
      recentMessageCount: 1,
    });
    expect(verdict).toEqual({ triggered: true, rule: "mention_or_command" });
  });

  it("triggers on a command", async () => {
    const verdict = await mentionOrCommandRule({
      message: message({ isCommand: true }),
      recentMessageCount: 1,
    });
    expect(verdict?.triggered).toBe(true);
  });

  it("has no opinion (null) when neither applies", async () => {
    const verdict = await mentionOrCommandRule({
      message: message(),
      recentMessageCount: 1,
    });
    expect(verdict).toBeNull();
  });
});

describe("createNameKeywordRule", () => {
  const rule = createNameKeywordRule("anya");

  it("triggers when the name appears as a whole word, case-insensitively", async () => {
    const verdict = await rule({
      message: message({ text: "does ANYA know the venue" }),
      recentMessageCount: 1,
    });
    expect(verdict).toEqual({ triggered: true, rule: "name_keyword" });
  });

  it("does not match a substring inside a different word", async () => {
    const verdict = await rule({
      message: message({ text: "the ananya design is done" }), // "ananya", not "anya"
      recentMessageCount: 1,
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion on a null-text message", async () => {
    const verdict = await rule({
      message: message({ text: null }),
      recentMessageCount: 1,
    });
    expect(verdict).toBeNull();
  });
});

describe("createRelevanceClassifierRule", () => {
  it("triggers when the gate says triggered", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => ({ score: 90, reason: "direct question" }),
    });
    const rule = createRelevanceClassifierRule({
      gate,
      volumeThreshold: 30,
      clock,
      log,
    });

    const verdict = await rule({
      message: message(),
      recentMessageCount: 1,
    });
    expect(verdict).toEqual({
      triggered: true,
      rule: "relevance_classifier",
      detail: "direct question",
    });
  });

  it("skips the classifier (returns null) when over the volume threshold", async () => {
    let classifyCalled = false;
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => {
        classifyCalled = true;
        return { score: 90, reason: "n/a" };
      },
    });
    const rule = createRelevanceClassifierRule({
      gate,
      volumeThreshold: 30,
      clock,
      log,
    });

    const verdict = await rule({
      message: message(),
      recentMessageCount: 31,
    });
    expect(verdict).toBeNull();
    expect(classifyCalled).toBe(false);
  });

  it("has no opinion on a null-text message", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldownMs: 60_000,
      classify: async () => ({ score: 90, reason: "n/a" }),
    });
    const rule = createRelevanceClassifierRule({
      gate,
      volumeThreshold: 30,
      clock,
      log,
    });

    const verdict = await rule({
      message: message({ text: null }),
      recentMessageCount: 1,
    });
    expect(verdict).toBeNull();
  });
});

function fakeConfig(overrides: {
  relevanceEnabled?: boolean;
  nameKeywordEnabled?: boolean;
  anthropicApiKey?: string;
}): Config {
  return {
    relevance: {
      enabled: overrides.relevanceEnabled ?? false,
      threshold: 70,
      cooldownMinutes: 5,
      volumeThreshold: 30,
      volumeWindowMinutes: 60,
      nameKeywordEnabled: overrides.nameKeywordEnabled ?? true,
    },
    model: {
      anthropicApiKey: overrides.anthropicApiKey ?? "",
      main: "claude-sonnet-5",
      cheap: "claude-haiku-4-5-20251001",
    },
  } as unknown as Config;
}

describe("buildGroupTriggerSetup", () => {
  it("always includes mentionOrCommandRule first", () => {
    const { rules } = buildGroupTriggerSetup(
      fakeConfig({ nameKeywordEnabled: false }),
      { clock, log },
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]).toBe(mentionOrCommandRule);
  });

  it("adds the name-keyword rule when enabled", () => {
    const { rules } = buildGroupTriggerSetup(
      fakeConfig({ nameKeywordEnabled: true }),
      { clock, log },
    );
    expect(rules).toHaveLength(2);
  });

  it("adds the relevance classifier rule only when enabled AND a real API key is configured", () => {
    const withoutKey = buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        relevanceEnabled: true,
        anthropicApiKey: "",
      }),
      { clock, log },
    );
    expect(withoutKey.rules).toHaveLength(1); // classifier rule skipped, key missing

    const withKey = buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        relevanceEnabled: true,
        anthropicApiKey: "sk-real-key",
      }),
      { clock, log },
    );
    expect(withKey.rules).toHaveLength(2);
  });

  it("returns a working volume tracker sized from config", () => {
    const { volumeTracker } = buildGroupTriggerSetup(fakeConfig({}), {
      clock,
      log,
    });
    expect(volumeTracker.recordAndCount(clock, "chat-1")).toBe(1);
  });
});
