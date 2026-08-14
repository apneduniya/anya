import { describe, expect, it } from "vitest";
import {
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
    });
  });

  it("suppresses a sticker sent last message", () => {
    const budget = computeExpressionBudget([sticker(), text("hi")]);
    expect(budget.stickerAllowed).toBe(false);
  });

  it("re-allows a sticker once enough of her own messages have passed", () => {
    const budget = computeExpressionBudget([
      text("ok"),
      text("sure"),
      text("sounds good"),
      sticker(),
    ]);
    // 3 of her own messages since the sticker — the configured window.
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
});

describe("buildExpressionDirective", () => {
  it("states availability as a computed fact, not prose guidance", () => {
    const line = buildExpressionDirective({
      stickerAllowed: false,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
    });
    expect(line).toContain("sticker: not available");
    expect(line).toContain('"waku waku" / "~nya": available');
    expect(line).not.toMatch(/occasionally|sometimes/i);
  });
});

describe("enforceExpressionBudget", () => {
  it("drops a suppressed sticker entirely, regardless of the directive", () => {
    const result = enforceExpressionBudget("Sounds good!", "excited", {
      stickerAllowed: false,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
    });
    expect(result.sticker).toBeNull();
    expect(result.text).toBe("Sounds good!");
  });

  it("keeps an allowed sticker untouched", () => {
    const result = enforceExpressionBudget("Sounds good!", "excited", {
      stickerAllowed: true,
      catchphraseAllowed: true,
      telepathyGagAllowed: true,
    });
    expect(result.sticker).toBe("excited");
  });

  it("strips a suppressed catchphrase out of the text cleanly", () => {
    const result = enforceExpressionBudget(
      "Waku waku, that's huge! Great work everyone.",
      null,
      { stickerAllowed: true, catchphraseAllowed: false, telepathyGagAllowed: true },
    );
    expect(result.text.toLowerCase()).not.toContain("waku waku");
    expect(result.text).toBe("that's huge! Great work everyone.");
    expect(result.text).not.toMatch(/\s{2,}/);
  });

  it("strips a suppressed telepathy gag out of the text cleanly", () => {
    const result = enforceExpressionBudget(
      "👁️👁️ Anya peeked at the board. It's next Friday.",
      null,
      { stickerAllowed: true, catchphraseAllowed: true, telepathyGagAllowed: false },
    );
    expect(result.text).not.toContain("👁️");
    expect(result.text).toContain("It's next Friday.");
  });

  it("leaves an allowed catchphrase/telepathy gag untouched", () => {
    const result = enforceExpressionBudget(
      "Waku waku, 👁️👁️ Anya knew it!",
      null,
      { stickerAllowed: true, catchphraseAllowed: true, telepathyGagAllowed: true },
    );
    expect(result.text).toContain("Waku waku");
    expect(result.text).toContain("👁️");
  });
});

describe("capEmojiDensity", () => {
  it("leaves a reply with few emoji untouched", () => {
    expect(capEmojiDensity("Great job! 🎉")).toBe("Great job! 🎉");
  });

  it("keeps the first N emoji and drops the rest", () => {
    const result = capEmojiDensity("Yay 🎉 so happy 😄 amazing 🥳 wow 🌟", 2);
    const emojiCount = [...result.matchAll(/\p{Extended_Pictographic}/gu)].length;
    expect(emojiCount).toBe(2);
    expect(result).toContain("🎉");
    expect(result).toContain("😄");
  });

  it("does not touch text with no emoji at all", () => {
    expect(capEmojiDensity("Sounds good, on it.")).toBe("Sounds good, on it.");
  });
});
