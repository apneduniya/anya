import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import { isTriggered } from "./trigger.js";

function fixture(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "abc",
    chatId: toJid("120363000000000000@g.us"),
    senderJid: toJid("919876543210@s.whatsapp.net"),
    senderName: "Priya",
    isGroup: true,
    kind: "text",
    text: "just chatting, nothing to do with Anya",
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

describe("isTriggered", () => {
  it("is false for an ordinary group message addressed to nobody", () => {
    expect(isTriggered(fixture())).toBe(false);
  });

  it("is true when Anya is @-mentioned", () => {
    expect(isTriggered(fixture({ isMentioned: true }))).toBe(true);
  });

  it("is true when the message starts with the configured command prefix", () => {
    expect(isTriggered(fixture({ isCommand: true }))).toBe(true);
  });

  it("is true when both signals are set", () => {
    expect(isTriggered(fixture({ isMentioned: true, isCommand: true }))).toBe(
      true,
    );
  });

  it("does not do its own string matching — a message merely containing '/' with isCommand false is not triggered", () => {
    expect(
      isTriggered(
        fixture({ text: "the date is 14/09/2026", isCommand: false }),
      ),
    ).toBe(false);
  });
});
