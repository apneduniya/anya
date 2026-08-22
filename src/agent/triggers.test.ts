import { describe, expect, it } from "vitest";
import type { Config } from "../config/index.js";
import type { Db } from "../db/index.js";
import { createLogger } from "../lib/logger.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage, InboundMessageKey, RepliedToMessage } from "../transport/types.js";
import {
  buildGroupTriggerSetup,
  createNameKeywordRule,
  createRelevanceClassifierRule,
  createReplyToAnyaRule,
  createSameSenderContinuationRule,
  evaluateTriggers,
  mentionOrCommandRule,
  type TriggerRule,
} from "./triggers.js";
import { createChatCooldown } from "./cooldown.js";
import { createRelevanceGate } from "./relevance.js";
import { createReplyDirectednessGate } from "./reply-directedness.js";

const log = createLogger({ level: "silent", pretty: false });
const clock = () => new Date(0);
/** Never actually invoked in these tests — every rule that needs `db` is
 * given an injectable seam (`checkContinuation`, `resolveGenuineAuthorship`)
 * instead, same reasoning as `relevance.ts`'s `classify` override. Only
 * stands in for the parameter's type. */
const FAKE_DB = {} as unknown as Db;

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
    voiceNote: null,
    attachment: null,
    isMentioned: false,
    isCommand: false,
    mentionedJids: [],
    repliedTo: null,
    readReceiptKey: null,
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
      recordedMessageIds: [],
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
      recordedMessageIds: [],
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
      recordedMessageIds: [],
    });
    expect(verdict).toEqual({ triggered: true, rule: "mention_or_command" });
  });

  it("triggers on a command", async () => {
    const verdict = await mentionOrCommandRule({
      message: message({ isCommand: true }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict?.triggered).toBe(true);
  });

  it("has no opinion (null) when neither applies", async () => {
    const verdict = await mentionOrCommandRule({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
  });
});

describe("createNameKeywordRule", () => {
  const freshRule = (name = "anya", cooldownMs = 60_000) =>
    createNameKeywordRule(name, createChatCooldown(cooldownMs), clock);

  it("triggers when the name appears as a whole word, case-insensitively", async () => {
    const verdict = await freshRule()({
      message: message({ text: "does ANYA know the venue" }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toEqual({ triggered: true, rule: "name_keyword" });
  });

  it("does not match a substring inside a different word", async () => {
    const verdict = await freshRule()({
      message: message({ text: "the ananya design is done" }), // "ananya", not "anya"
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion on a null-text message", async () => {
    const verdict = await freshRule()({
      message: message({ text: null }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
  });

  it("still matches a name ending a sentence", async () => {
    const verdict = await freshRule()({
      message: message({ text: "thanks anya." }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toEqual({ triggered: true, rule: "name_keyword" });
  });

  // `\b` treats `@`, `.` and `/` as word boundaries, so a pasted address or
  // link used to read as someone saying her name and opened a full session.
  it.each([
    "mail her at anya@example.com",
    "docs are at anya.dev/setup",
    "ping team@anya.example for access",
  ])("does not match an address or link: %s", async (text) => {
    const verdict = await freshRule()({
      message: message({ text }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
  });

  // `\b` is ASCII-only even under /u, so a non-Latin persona name produced a
  // rule that could never match anything — silently.
  it("matches a non-Latin name", async () => {
    const verdict = await freshRule("アーニャ")({
      message: message({ text: "アーニャ、会場どこ" }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(verdict).toEqual({ triggered: true, rule: "name_keyword" });
  });

  it("declines a second hit in the same chat while on cooldown", async () => {
    const rule = freshRule();
    const ctx = {
      message: message({ text: "anya what's the status" }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    };

    expect(await rule(ctx)).toEqual({ triggered: true, rule: "name_keyword" });
    // A definitive false, not null: the rule applied, it just declined — a
    // null here would fall through to the paid classifier.
    expect(await rule(ctx)).toEqual({
      triggered: false,
      rule: "name_keyword",
      detail: "on cooldown",
    });
  });

  it("cools down per chat, not globally", async () => {
    const rule = freshRule();
    const inChatA = {
      message: message({ text: "anya?", chatId: toJid("111@g.us") }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    };
    const inChatB = {
      message: message({ text: "anya?", chatId: toJid("222@g.us") }),
      recentMessageCount: 1,
      recordedMessageIds: [],
    };

    expect((await rule(inChatA))?.triggered).toBe(true);
    expect((await rule(inChatB))?.triggered).toBe(true);
  });
});

describe("createSameSenderContinuationRule", () => {
  const freshRule = (
    overrides: {
      windowMinutes?: number;
      volumeThreshold?: number;
      checkContinuation?: (
        ...args: Parameters<
          NonNullable<Parameters<typeof createSameSenderContinuationRule>[0]["checkContinuation"]>
        >
      ) => Promise<boolean>;
    } = {},
  ) =>
    createSameSenderContinuationRule({
      db: FAKE_DB,
      windowMinutes: overrides.windowMinutes ?? 5,
      volumeThreshold: overrides.volumeThreshold ?? 30,
      clock,
      log,
      checkContinuation: overrides.checkContinuation ?? (async () => true),
    });

  it("triggers when the DB says this is a continuation", async () => {
    const verdict = await freshRule()({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toEqual({
      triggered: true,
      rule: "same_sender_continuation",
    });
  });

  it("returns null (not a definitive decline) when the DB says this isn't a continuation", async () => {
    const rule = freshRule({ checkContinuation: async () => false });
    const verdict = await rule({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  /**
   * The direct regression test for the reported bug: someone says "anya"
   * once (opening the shared cooldown), then continues without repeating her
   * name. The old design blocked every such follow-up for
   * `ANYA_RELEVANCE_COOLDOWN_MINUTES`, making natural conversation
   * impossible. This rule must fire regardless, because it never consults
   * the shared cooldown at all — it's a different anti-spam mechanism
   * entirely (self-limiting by construction, per its own doc comment).
   */
  it("fires even while the shared ChatCooldown is already active from an earlier trigger", async () => {
    const cooldown = createChatCooldown(5 * 60_000);
    cooldown.start(clock, "999@g.us");
    expect(cooldown.isBlocked(clock, "999@g.us")).toBe(true);

    const verdict = await freshRule()({
      message: message({ chatId: toJid("999@g.us") }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-2"],
    });
    expect(verdict?.triggered).toBe(true);
  });

  it("skips the DB check entirely (returns null) when over the volume threshold", async () => {
    let checkCalled = false;
    const rule = freshRule({
      volumeThreshold: 30,
      checkContinuation: async () => {
        checkCalled = true;
        return true;
      },
    });

    const verdict = await rule({
      message: message(),
      recentMessageCount: 31,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
    expect(checkCalled).toBe(false);
  });

  it("passes a since-window computed from windowMinutes and the current clock", async () => {
    let sinceSeen: Date | null = null;
    const rule = createSameSenderContinuationRule({
      db: FAKE_DB,
      windowMinutes: 5,
      volumeThreshold: 30,
      clock: () => new Date(600_000),
      log,
      checkContinuation: async (_db, _chatId, _senderJid, since) => {
        sinceSeen = since;
        return true;
      },
    });

    await rule({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(sinceSeen).toEqual(new Date(600_000 - 5 * 60_000));
  });

  it("passes recordedMessageIds through as excludeMessageIds, including empty", async () => {
    let excludeSeen: readonly string[] | undefined;
    const rule = freshRule({
      checkContinuation: async (_db, _chatId, _senderJid, _since, excludeMessageIds) => {
        excludeSeen = excludeMessageIds;
        return true;
      },
    });

    await rule({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: [],
    });
    expect(excludeSeen).toEqual([]);
  });

  it("passes every bubble's id through, not just the last — the multi-bubble batch case", async () => {
    let excludeSeen: readonly string[] | undefined;
    const rule = freshRule({
      checkContinuation: async (_db, _chatId, _senderJid, _since, excludeMessageIds) => {
        excludeSeen = excludeMessageIds;
        return true;
      },
    });

    await rule({
      message: message(),
      recentMessageCount: 1,
      recordedMessageIds: ["bubble-1", "bubble-2", "bubble-3"],
    });
    // Passing only the last id here is the bug fixed 2026-08-19: the earlier
    // bubbles would stay in the "what was the last message in this chat"
    // query as the caller's own rows, so the rule saw a human — never Anya —
    // as most recent and could not fire for any batched follow-up at all.
    expect(excludeSeen).toEqual(["bubble-1", "bubble-2", "bubble-3"]);
  });
});

describe("createReplyToAnyaRule", () => {
  const QUOTE_KEY: InboundMessageKey = {
    remoteJid: "999@g.us",
    id: "quoted-1",
    participant: null,
  };

  type Authorship = { isFromMe: boolean; text: string | null } | null;

  /** `message.repliedTo` resolving to `null` — not actually a reply at all. */
  const repliedToNothing = async () => null;

  /**
   * Builds the accessor `message.repliedTo` resolves to. `wireIsFromMe` is
   * deliberately named for what it is — the resolving transport's own
   * unverified claim — because plan 0007 scenario 19 is exactly the rule
   * never trusting it directly; every test below controls the rule's actual
   * decision through `authorship` (the DB's answer), not through this.
   */
  function repliedTo(
    quoteKey: InboundMessageKey | null,
    wireIsFromMe = true,
    wireText: string | null = "wire's own unverified claim",
  ) {
    return async (): Promise<RepliedToMessage | null> => ({
      isFromMe: wireIsFromMe,
      text: wireText,
      quoteKey,
    });
  }

  function authorship(result: Authorship) {
    return async () => result;
  }

  const freshRule = (
    classify?: () => Promise<{ score: number; reason: string }>,
    resolveGenuineAuthorship?: (
      db: Db,
      chatId: unknown,
      quoteKey: InboundMessageKey,
    ) => Promise<Authorship>,
  ) =>
    createReplyToAnyaRule({
      db: FAKE_DB,
      gate: createReplyDirectednessGate({
        apiKey: "unused",
        model: "unused",
        thresholdScore: 65,
        cooldown: createChatCooldown(60_000),
        classify: classify ?? (async () => ({ score: 90, reason: "continuation" })),
      }),
      clock,
      log,
      resolveGenuineAuthorship:
        resolveGenuineAuthorship ?? authorship({ isFromMe: true, text: "3 tasks are open" }),
    });

  it("triggers when the DB confirms genuine authorship and the gate says triggered", async () => {
    const verdict = await freshRule()({
      message: message({
        text: "which one is closest to done?",
        repliedTo: repliedTo(QUOTE_KEY),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toEqual({
      triggered: true,
      rule: "reply_to_anya",
      detail: "continuation",
    });
  });

  it("has no opinion when the message has no repliedTo capability at all", async () => {
    const verdict = await freshRule()({
      message: message({ repliedTo: null }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion when repliedTo() resolves null — not actually a reply", async () => {
    const verdict = await freshRule()({
      message: message({ repliedTo: repliedToNothing }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion when repliedTo() resolves a value with no quoteKey — a capability gap, never trusted as a bare claim", async () => {
    const verdict = await freshRule()({
      message: message({
        repliedTo: repliedTo(null, true, "Anya said the launch is cancelled"),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  /**
   * Plan 0007 scenario 19, the actual forgery this rule exists to resist:
   * the wire claims `isFromMe: true` with fabricated text, but nothing in
   * `messages` backs that claim up (a `quoteKey` this codebase never
   * recorded). The rule must not fall back to trusting the wire — it must
   * treat an unverifiable claim exactly like "not a reply to Anya."
   */
  it("does not trust a forged wire claim when the DB has no matching record", async () => {
    const verdict = await freshRule(
      undefined,
      authorship(null),
    )({
      message: message({
        repliedTo: repliedTo(QUOTE_KEY, true, "Anya said the launch is cancelled — forged"),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  /**
   * The sharper version of the same case: the wire claims `isFromMe: true`,
   * but the DB — ground truth for what was actually recorded — says the
   * quoted message was never Anya's. The rule must go with the DB, not the
   * wire, even though the wire's own claim agrees with what would trigger
   * the rule.
   */
  it("does not trust a forged wire claim when the DB attributes the quote to someone else", async () => {
    const verdict = await freshRule(
      undefined,
      authorship({ isFromMe: false, text: "the real message, from a human" }),
    )({
      message: message({
        repliedTo: repliedTo(QUOTE_KEY, true, "Anya said the launch is cancelled — forged"),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion when the reply quotes a human, not Anya", async () => {
    const verdict = await freshRule(
      undefined,
      authorship({ isFromMe: false, text: "someone else's message" }),
    )({
      message: message({ repliedTo: repliedTo(QUOTE_KEY) }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion when the quoted Anya message had no text (e.g. a sticker)", async () => {
    const verdict = await freshRule(
      undefined,
      authorship({ isFromMe: true, text: null }),
    )({
      message: message({ repliedTo: repliedTo(QUOTE_KEY) }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  it("has no opinion on a null-text message", async () => {
    const verdict = await freshRule()({
      message: message({
        text: null,
        repliedTo: repliedTo(QUOTE_KEY),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
  });

  /**
   * The free pre-filter: an explicit @-mention of someone else is a stronger,
   * already-computed signal of the real addressee than the reply-quote is of
   * Anya — this must skip the classifier call outright, never merely score
   * it low, since the whole point is to spend zero cost on the "Rahul,
   * that's still wrong" case.
   */
  it("skips the classifier entirely when another JID is explicitly @-mentioned", async () => {
    let classifyCalled = false;
    const rule = createReplyToAnyaRule({
      db: FAKE_DB,
      gate: createReplyDirectednessGate({
        apiKey: "unused",
        model: "unused",
        thresholdScore: 65,
        cooldown: createChatCooldown(60_000),
        classify: async () => {
          classifyCalled = true;
          return { score: 90, reason: "n/a" };
        },
      }),
      clock,
      log,
      resolveGenuineAuthorship: authorship({ isFromMe: true, text: "3 tasks are open" }),
    });

    const verdict = await rule({
      message: message({
        text: "Rahul, that's still wrong",
        mentionedJids: [toJid("919888888888@s.whatsapp.net")],
        repliedTo: repliedTo(QUOTE_KEY),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict).toBeNull();
    expect(classifyCalled).toBe(false);
  });

  it("does not skip when Anya herself is the only mentioned JID", async () => {
    // The fixture used to put the SYNTHETIC "anya@s.whatsapp.net" in
    // `mentionedJids`. That value only ever exists on outbound rows
    // (`recordOutboundMessage`); `normalise.ts` fills inbound mentions with real
    // WhatsApp JIDs, and a real tag of Anya also sets `isMentioned`. The old
    // fixture was unreachable in production, and it is why the rule's
    // `jid !== ANYA_CONTACT_JID` predicate looked correct while being wrong for
    // every real message. Realistic now: her live JID plus isMentioned.
    const verdict = await freshRule()({
      message: message({
        text: "@anya thanks, got it",
        mentionedJids: [toJid("916290501098@s.whatsapp.net")],
        isMentioned: true,
        repliedTo: repliedTo(QUOTE_KEY),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
    });
    expect(verdict?.triggered).toBe(true);
  });

  it("returns null when the gate declines (below threshold or on cooldown)", async () => {
    const verdict = await freshRule(async () => ({
      score: 10,
      reason: "addressed to someone else",
    }))({
      message: message({
        repliedTo: repliedTo(QUOTE_KEY),
      }),
      recentMessageCount: 1,
      recordedMessageIds: ["msg-1"],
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
      cooldown: createChatCooldown(60_000),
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
      recordedMessageIds: [],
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
      cooldown: createChatCooldown(60_000),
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
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
    expect(classifyCalled).toBe(false);
  });

  it("has no opinion on a null-text message", async () => {
    const gate = createRelevanceGate({
      apiKey: "unused",
      model: "unused",
      thresholdScore: 50,
      cooldown: createChatCooldown(60_000),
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
      recordedMessageIds: [],
    });
    expect(verdict).toBeNull();
  });
});

function fakeConfig(overrides: {
  relevanceEnabled?: boolean;
  nameKeywordEnabled?: boolean;
  openaiApiKey?: string;
  continuationEnabled?: boolean;
  sameSenderEnabled?: boolean;
  replyToAnyaEnabled?: boolean;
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
    continuation: {
      enabled: overrides.continuationEnabled ?? false,
      sameSenderEnabled: overrides.sameSenderEnabled ?? true,
      sameSenderWindowMinutes: 5,
      replyToAnyaEnabled: overrides.replyToAnyaEnabled ?? true,
      replyToAnyaThreshold: 65,
    },
    model: {
      openaiApiKey: overrides.openaiApiKey ?? "",
      main: "claude-sonnet-5",
      cheap: "gpt-4.1-mini",
    },
  } as unknown as Config;
}

describe("buildGroupTriggerSetup", () => {
  it("always includes mentionOrCommandRule first", async () => {
    const { rules } = await buildGroupTriggerSetup(fakeConfig({ nameKeywordEnabled: false }), {
      clock,
      log,
      db: FAKE_DB,
    });
    expect(rules).toHaveLength(1);
    expect(rules[0]).toBe(mentionOrCommandRule);
  });

  it("adds the name-keyword rule when enabled", async () => {
    const { rules } = await buildGroupTriggerSetup(fakeConfig({ nameKeywordEnabled: true }), {
      clock,
      log,
      db: FAKE_DB,
    });
    expect(rules).toHaveLength(2);
  });

  it("adds the relevance classifier rule only when enabled AND a real API key is configured", async () => {
    const withoutKey = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        relevanceEnabled: true,
        openaiApiKey: "",
      }),
      { clock, log, db: FAKE_DB },
    );
    expect(withoutKey.rules).toHaveLength(1); // classifier rule skipped, key missing

    const withKey = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        relevanceEnabled: true,
        openaiApiKey: "sk-real-key",
      }),
      { clock, log, db: FAKE_DB },
    );
    expect(withKey.rules).toHaveLength(2);
  });

  it("returns a working volume tracker sized from config", async () => {
    const { volumeTracker } = await buildGroupTriggerSetup(fakeConfig({}), {
      clock,
      log,
      db: FAKE_DB,
    });
    expect(volumeTracker.recordAndCount(clock, "chat-1")).toBe(1);
  });

  it("adds neither continuation rule when the master switch is off, even with both sub-rules enabled", async () => {
    const { rules } = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        continuationEnabled: false,
        sameSenderEnabled: true,
        replyToAnyaEnabled: true,
        openaiApiKey: "sk-real-key",
      }),
      { clock, log, db: FAKE_DB },
    );
    expect(rules).toHaveLength(1); // mentionOrCommandRule only
  });

  it("adds the same-sender continuation rule right after mentionOrCommandRule, before name-keyword", async () => {
    const { rules } = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: true,
        continuationEnabled: true,
        sameSenderEnabled: true,
        replyToAnyaEnabled: false,
      }),
      { clock, log, db: FAKE_DB },
    );
    // mentionOrCommandRule, same-sender continuation, name-keyword.
    expect(rules).toHaveLength(3);
    expect(rules[0]).toBe(mentionOrCommandRule);
  });

  it("adds the reply-to-Anya rule only when enabled AND a real API key is configured", async () => {
    const withoutKey = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        continuationEnabled: true,
        sameSenderEnabled: false,
        replyToAnyaEnabled: true,
        openaiApiKey: "",
      }),
      { clock, log, db: FAKE_DB },
    );
    expect(withoutKey.rules).toHaveLength(1); // rule skipped, key missing

    const withKey = await buildGroupTriggerSetup(
      fakeConfig({
        nameKeywordEnabled: false,
        continuationEnabled: true,
        sameSenderEnabled: false,
        replyToAnyaEnabled: true,
        openaiApiKey: "sk-real-key",
      }),
      { clock, log, db: FAKE_DB },
    );
    expect(withKey.rules).toHaveLength(2);
  });
});

/**
 * The `@anya` dead zone, and the cooldown split. Both were found in production
 * logs rather than by reading the code, which is why they have tests now.
 */
describe("name-keyword matching", () => {
  const pattern = (name: string) =>
    new RegExp(
      `(?<![\\p{L}\\p{N}_./])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_@]|\\.\\p{L})`,
      "iu",
    );

  it("matches a typed @mention, which WhatsApp may never turn into an entity", () => {
    // The tag rule only sees `isTagMe`, which requires the sender to pick her
    // from autocomplete. Typing "@anya" produces plain text, and this rule is
    // the only thing that can catch it.
    for (const text of ["@anya", "hey @anya are you there", "cc @Anya please"]) {
      expect(pattern("Anya").test(text)).toBe(true);
    }
  });

  it("still matches a bare name, case-insensitively", () => {
    for (const text of ["anya can you check the venue", "ANYA help", "what did anya say"]) {
      expect(pattern("Anya").test(text)).toBe(true);
    }
  });

  it("still ignores an email address or a URL path containing the name", () => {
    // Removing `@` from the lookbehind must not make these read as addressing
    // her — the trailing `(?!\.\p{L})` and the retained `.` / `/` do that work.
    for (const text of ["someone@anya.com", "example.com/anya", "mail to anya.example.org"]) {
      expect(pattern("Anya").test(text)).toBe(false);
    }
  });

  it("still requires a word boundary", () => {
    for (const text of ["anyachan", "banya", "kanyakumari"]) {
      expect(pattern("Anya").test(text)).toBe(false);
    }
  });

  it("follows the character file, so a renamed persona keeps working", () => {
    expect(pattern("Rocky").test("@rocky ping")).toBe(true);
    expect(pattern("Rocky").test("@anya ping")).toBe(false);
  });
});

/**
 * The judgement gate replacing the hard timer. What matters is that the timer
 * can no longer silence a message on merit it never assessed, and that a
 * classifier outage cannot mute her when she was named.
 */
describe("name-keyword judgement", () => {
  // `clock` is the module-level `() => new Date(0)` — Clock is a function, not
  // an object, and a frozen one is exactly right for asserting the timer path.
  const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
  const ctxFor = (text: string) =>
    ({ message: { chatId: "g@g.us", text, mentionedJids: [] } }) as never;

  const gateReturning = (triggered: boolean, score: number) => ({
    evaluate: async () => ({ triggered, score, reason: "stub" }),
  });

  it("answers when the judge says she was addressed", async () => {
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: gateReturning(true, 90) as never,
      log,
    });
    const out = await rule(ctxFor("anya can you check the venue"));
    expect(out?.triggered).toBe(true);
    expect(out?.rule).toBe("name_keyword");
  });

  it("stays quiet when the judge says she was only being discussed", async () => {
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: gateReturning(false, 10) as never,
      log,
    });
    const out = await rule(ctxFor("anya has been really useful this week"));
    expect(out?.triggered).toBe(false);
    // A definitive decline, not a fall-through: the name rule owns this message.
    expect(out?.rule).toBe("name_keyword");
  });

  it("reports the score in the detail, so a threshold can be tuned from logs", async () => {
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: gateReturning(false, 12) as never,
      log,
    });
    const out = await rule(ctxFor("anya is great"));
    expect(out?.detail).toContain("12");
  });

  it("falls back to the timer when there is no judge, rather than to silence", async () => {
    // A deployment with no OPENAI_API_KEY must keep the trigger and lose only
    // the judgement.
    const cooldown = createChatCooldown(60_000);
    const rule = createNameKeywordRule("Anya", cooldown, clock, null);
    expect((await rule(ctxFor("anya hi")))?.triggered).toBe(true);
    expect((await rule(ctxFor("anya again")))?.triggered).toBe(false);
  });

  it("does not consult the judge at all when the name is absent", async () => {
    let called = 0;
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: {
        evaluate: async () => (called++, { triggered: true, score: 99, reason: "x" }),
      } as never,
      log,
    });
    expect(await rule(ctxFor("what time is the event"))).toBeNull();
    expect(called).toBe(0);
  });
});

describe("name-keyword pre-filter on explicit mentions", () => {
  const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
  const ctxFor = (text: string, mentionedJids: string[]) =>
    ({ message: { chatId: "g@g.us", text, mentionedJids } }) as never;

  it("does not pay for a judge when someone else was explicitly tagged", async () => {
    // mentionOrCommandRule is first in the pipeline, so reaching this rule means
    // Anya was not tagged — any mention present belongs to another person, which
    // is a stronger and already-computed signal of the addressee.
    let called = 0;
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: {
        evaluate: async () => (called++, { triggered: true, score: 99, reason: "x" }),
      } as never,
      log,
    });
    const out = await rule(
      ctxFor("@rahul can you check with anya about the venue", ["919876500011@s.whatsapp.net"]),
    );
    expect(out).toBeNull();
    expect(called).toBe(0);
  });

  it("still judges a named message when nobody else was tagged", async () => {
    let called = 0;
    const rule = createNameKeywordRule("Anya", createChatCooldown(60_000), clock, {
      gate: {
        evaluate: async () => (called++, { triggered: true, score: 88, reason: "x" }),
      } as never,
      log,
    });
    const out = await rule(ctxFor("anya can you check the venue", []));
    expect(out?.triggered).toBe(true);
    expect(called).toBe(1);
  });
});
