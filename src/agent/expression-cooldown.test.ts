import { describe, expect, it } from "vitest";
import {
  EMOJI_REPEAT_COOLDOWN_MESSAGES,
  STICKER_COOLDOWN_MESSAGES,
  buildExpressionDirective,
  capEmojiDensity,
  computeExpressionBudget,
  enforceExpressionBudget,
  type RecentAnyaMessage,
} from "./expression-cooldown.js";

function text(body: string): RecentAnyaMessage {
  return { kind: "text", body };
}
function sticker(): RecentAnyaMessage {
  return { kind: "sticker", body: "[sticker: excited]" };
}

describe("computeExpressionBudget", () => {
  it("allows everything when there is no history at all", () => {
    const budget = computeExpressionBudget([]);
    expect(budget).toEqual({
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
  });

  it("suppresses a sticker sent last message", () => {
    const budget = computeExpressionBudget([sticker(), text("hi")]);
    expect(budget.stickerAllowed).toBe(false);
  });

  it("re-allows a sticker once enough of her own messages have passed", () => {
    const budget = computeExpressionBudget([
      ...Array.from({ length: STICKER_COOLDOWN_MESSAGES }, () => text("ok")),
      sticker(),
    ]);
    // STICKER_COOLDOWN_MESSAGES of her own messages since the sticker —
    // the configured window (built dynamically, not a hardcoded count, so
    // this doesn't drift if the constant is ever retuned).
    expect(budget.stickerAllowed).toBe(true);
  });

  it("suppresses the catchphrase independently of the sticker cooldown", () => {
    const budget = computeExpressionBudget([text("Waku waku, that's huge!")]);
    expect(budget.catchphraseAllowed).toBe(false);
    expect(budget.stickerAllowed).toBe(true);
  });

  it("suppresses the telepathy gag independently of the catchphrase cooldown", () => {
    const budget = computeExpressionBudget([
      text("👁️👁️ Anya peeked at the board."),
    ]);
    expect(budget.telepathyGagAllowed).toBe(false);
    expect(budget.catchphraseAllowed).toBe(true);
  });

  it("matches the catchphrase via the ~nya suffix form too", () => {
    const budget = computeExpressionBudget([text("Officially, yes~nya.")]);
    expect(budget.catchphraseAllowed).toBe(false);
  });

  it("does not let a non-Anya message reset a cooldown (already filtered upstream, but stays correct if given a mixed list)", () => {
    // computeExpressionBudget trusts its input is Anya-only, per
    // loadRecentAnyaMessages's contract — this just documents that a
    // stray non-matching row doesn't accidentally satisfy a pattern.
    const budget = computeExpressionBudget([text("normal reply")]);
    expect(budget.stickerAllowed).toBe(true);
    expect(budget.catchphraseAllowed).toBe(true);
    expect(budget.telepathyGagAllowed).toBe(true);
  });

  // Live-observed 2026-08-15: five consecutive real replies each ended in
  // 👀 — a character never mentioned anywhere in the character file, so a
  // generic per-emoji cooldown is what catches it, not a fourth hardcoded
  // pattern naming that one character specifically.
  it("puts any emoji used in a recent reply on cooldown, not just the two named flourishes", () => {
    const budget = computeExpressionBudget([
      text("want it as a note instead? 👀"),
    ]);
    expect(budget.recentlyUsedEmoji).toContain("👀");
  });

  it("collects every distinct emoji across the whole cooldown window, not just the last message", () => {
    const budget = computeExpressionBudget([
      text("no plugin store hiding here 👀"),
      text("still just texty notes territory 👀"),
      text("no doc-generator on this end 🔥"),
    ]);
    expect(budget.recentlyUsedEmoji).toContain("👀");
    expect(budget.recentlyUsedEmoji).toContain("🔥");
    // A repeated character across the window is still one cooldown entry.
    expect(budget.recentlyUsedEmoji.filter((e) => e === "👀")).toHaveLength(1);
  });

  it("does not put an emoji on cooldown once it has aged out of the window", () => {
    const budget = computeExpressionBudget([
      ...Array.from({ length: EMOJI_REPEAT_COOLDOWN_MESSAGES }, () =>
        text("ok"),
      ),
      text("want a note instead? 👀"),
    ]);
    // EMOJI_REPEAT_COOLDOWN_MESSAGES of her own messages since the 👀 —
    // the configured window (built dynamically, not a hardcoded count).
    expect(budget.recentlyUsedEmoji).not.toContain("👀");
  });

  it("leaves recentlyUsedEmoji empty when nothing in the window has an emoji at all", () => {
    const budget = computeExpressionBudget([text("plain text reply")]);
    expect(budget.recentlyUsedEmoji).toEqual([]);
  });
});

describe("buildExpressionDirective", () => {
  it("states availability as a computed fact, not prose guidance", () => {
    const line = buildExpressionDirective({
      stickerAllowed: false,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
    expect(line).toContain("sticker: not available");
    expect(line).toContain('"waku waku" / "~nya": available');
    expect(line).not.toMatch(/occasionally|sometimes/i);
  });

  it("names the specific emoji already used, when any are on cooldown", () => {
    const line = buildExpressionDirective({
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: ["👀"],
    });
    expect(line).toContain("👀");
    expect(line.toLowerCase()).toContain("don't repeat");
  });

  it("omits the emoji-cooldown line entirely when nothing is on cooldown", () => {
    const line = buildExpressionDirective({
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
    expect(line.toLowerCase()).not.toContain("don't repeat");
  });
});

describe("enforceExpressionBudget", () => {
  it("drops a suppressed sticker entirely, regardless of the directive", () => {
    const result = enforceExpressionBudget("Sounds good!", "excited", {
      stickerAllowed: false,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
    expect(result.sticker).toBeNull();
    expect(result.text).toBe("Sounds good!");
  });

  it("keeps an allowed sticker untouched", () => {
    const result = enforceExpressionBudget("Sounds good!", "excited", {
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
    expect(result.sticker).toBe("excited");
  });

  it("strips a suppressed catchphrase out of the text cleanly", () => {
    const result = enforceExpressionBudget(
      "Waku waku, that's huge! Great work everyone.",
      null,
      {
        stickerAllowed: true,
        catchphraseAllowed: false,
        telepathyGagAllowed: true,
        recentlyUsedEmoji: [],
      },
    );
    expect(result.text.toLowerCase()).not.toContain("waku waku");
    expect(result.text).toBe("that's huge! Great work everyone.");
    expect(result.text).not.toMatch(/\s{2,}/);
  });

  it("strips a suppressed telepathy gag out of the text cleanly", () => {
    const result = enforceExpressionBudget(
      "👁️👁️ Anya peeked at the board. It's next Friday.",
      null,
      {
        stickerAllowed: true,
        catchphraseAllowed: true,
        telepathyGagAllowed: false,
        recentlyUsedEmoji: [],
      },
    );
    expect(result.text).not.toContain("👁️");
    expect(result.text).toContain("It's next Friday.");
  });

  it("leaves an allowed catchphrase/telepathy gag untouched", () => {
    const result = enforceExpressionBudget(
      "Waku waku, 👁️👁️ Anya knew it!",
      null,
      {
        stickerAllowed: true,
        catchphraseAllowed: true,
        telepathyGagAllowed: true,
        recentlyUsedEmoji: [],
      },
    );
    expect(result.text).toContain("Waku waku");
    expect(result.text).toContain("👁️");
  });

  it("strips an emoji that's on cooldown from a repeat reply", () => {
    const result = enforceExpressionBudget(
      "want it as a note instead? 👀",
      null,
      {
        stickerAllowed: true,
        catchphraseAllowed: true,
        telepathyGagAllowed: true,
        recentlyUsedEmoji: ["👀"],
      },
    );
    expect(result.text).not.toContain("👀");
    expect(result.text).toBe("want it as a note instead?");
  });

  it("only strips the specific emoji on cooldown, leaving a different one untouched", () => {
    const result = enforceExpressionBudget(
      "no plugin store hiding here 👀 but here's a 🔥 idea",
      null,
      {
        stickerAllowed: true,
        catchphraseAllowed: true,
        telepathyGagAllowed: true,
        recentlyUsedEmoji: ["👀"],
      },
    );
    expect(result.text).not.toContain("👀");
    expect(result.text).toContain("🔥");
  });

  it("leaves emoji untouched when nothing is on cooldown", () => {
    const result = enforceExpressionBudget("here's a fresh one 👀", null, {
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
      recentlyUsedEmoji: [],
    });
    expect(result.text).toContain("👀");
  });
});

describe("capEmojiDensity", () => {
  it("leaves a reply with few emoji untouched", () => {
    expect(capEmojiDensity("Great job! 🎉")).toBe("Great job! 🎉");
  });

  it("keeps the first N emoji and drops the rest", () => {
    const result = capEmojiDensity("Yay 🎉 so happy 😄 amazing 🥳 wow 🌟", 2);
    const emojiCount = [...result.matchAll(/\p{Extended_Pictographic}/gu)]
      .length;
    expect(emojiCount).toBe(2);
    expect(result).toContain("🎉");
    expect(result).toContain("😄");
  });

  it("does not touch text with no emoji at all", () => {
    expect(capEmojiDensity("Sounds good, on it.")).toBe("Sounds good, on it.");
  });

  it("preserves a bare newline the model wrote for bubble-marker.ts to split on", () => {
    // Regression (code review, PR #28): this used to collapse \s{2,},
    // which silently ate a blank-line paragraph break down to a single
    // space before extractBubbleMarkers ever ran, defeating the
    // newline-default bubble split for any reply that also triggered
    // emoji-density capping.
    expect(capEmojiDensity("First thought.\nSecond thought.")).toBe(
      "First thought.\nSecond thought.",
    );
    expect(capEmojiDensity("First thought.\n\nSecond thought.")).toBe(
      "First thought.\nSecond thought.",
    );
  });

  it("still collapses repeated horizontal whitespace left behind by dropping excess emoji", () => {
    const result = capEmojiDensity("Yay 🎉  🎉  so happy", 1);
    expect(result).toBe("Yay 🎉 so happy");
  });
});
