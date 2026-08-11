import { describe, expect, it } from "vitest";
import {
  toInboundImage,
  toInboundMessage,
  toMessageKind,
} from "./normalise.js";
import type { ParsedMessageContext } from "./schema.js";

function fixture(
  overrides: Partial<ParsedMessageContext> = {},
): ParsedMessageContext {
  return {
    uniqueId: "hash-abc123",
    roomId: "120363012345678901@g.us",
    senderId: "919876543210@s.whatsapp.net",
    senderName: "Priya",
    chatType: "text",
    text: "hello group",
    isFromMe: false,
    isGroup: true,
    isTagMe: false,
    isPrefix: false,
    timestamp: 1_755_000_000_000,
    ...overrides,
  };
}

describe("toMessageKind", () => {
  it("maps every kind this codebase models", () => {
    expect(toMessageKind("text")).toBe("text");
    expect(toMessageKind("image")).toBe("image");
    expect(toMessageKind("video")).toBe("video");
    expect(toMessageKind("audio")).toBe("audio");
    expect(toMessageKind("document")).toBe("document");
    expect(toMessageKind("sticker")).toBe("sticker");
    expect(toMessageKind("poll")).toBe("poll");
  });

  it("degrades every unmodelled vendor kind to 'unsupported', never throws", () => {
    expect(toMessageKind("contact")).toBe("unsupported");
    expect(toMessageKind("location")).toBe("unsupported");
    expect(toMessageKind("buttons")).toBe("unsupported");
    expect(toMessageKind("unknown")).toBe("unsupported");
    // A vendor kind not in the known union at all — the type system won't allow
    // this to happen from a real parse, but the runtime behaviour must still hold.
    expect(toMessageKind("some-future-kind-we-have-never-seen" as never)).toBe(
      "unsupported",
    );
  });
});

describe("toInboundMessage", () => {
  it("maps roomId to chatId, not the vendor's chatId field (which is a message id, not a chat id)", () => {
    const message = toInboundMessage(fixture(), {});
    expect(message?.chatId).toBe("120363012345678901@g.us");
  });

  it("maps uniqueId to our provider message id, not the vendor's chatId field", () => {
    const message = toInboundMessage(fixture(), {});
    expect(message?.id).toBe("hash-abc123");
  });

  it("maps senderId to a branded senderJid", () => {
    const message = toInboundMessage(fixture(), {});
    expect(message?.senderJid).toBe("919876543210@s.whatsapp.net");
  });

  it("maps isTagMe to isMentioned without making any decision from it", () => {
    expect(toInboundMessage(fixture({ isTagMe: true }), {})?.isMentioned).toBe(
      true,
    );
    expect(toInboundMessage(fixture({ isTagMe: false }), {})?.isMentioned).toBe(
      false,
    );
  });

  it("maps isPrefix to isCommand without making any decision from it", () => {
    expect(toInboundMessage(fixture({ isPrefix: true }), {})?.isCommand).toBe(
      true,
    );
    expect(toInboundMessage(fixture({ isPrefix: false }), {})?.isCommand).toBe(
      false,
    );
  });

  it("maps an empty text string to null rather than an empty string", () => {
    const message = toInboundMessage(fixture({ text: "" }), {});
    expect(message?.text).toBeNull();
  });

  it("preserves non-empty text", () => {
    const message = toInboundMessage(fixture({ text: "hello" }), {});
    expect(message?.text).toBe("hello");
  });

  it("converts the epoch-ms timestamp to a Date", () => {
    const message = toInboundMessage(
      fixture({ timestamp: 1_755_000_000_000 }),
      {},
    );
    expect(message?.sentAt).toEqual(new Date(1_755_000_000_000));
  });

  it("carries the raw payload through untouched — sanitisation happens later, in repository.ts", () => {
    const raw = { text: "hello group", isForwarded: false };
    const message = toInboundMessage(fixture(), raw);
    expect(message?.raw).toBe(raw);
  });

  it("returns null when roomId is unresolvable, rather than fabricating a chat id", () => {
    expect(toInboundMessage(fixture({ roomId: null }), {})).toBeNull();
  });

  it("throws on a structurally invalid senderId rather than silently passing it through", () => {
    expect(() =>
      toInboundMessage(fixture({ senderId: "not-a-jid" }), {}),
    ).toThrow(/not a recognised WhatsApp JID/);
  });

  it("maps a DM context (isGroup false, roomId is the peer's JID) the same way as a group", () => {
    const message = toInboundMessage(
      fixture({ isGroup: false, roomId: "919876543210@s.whatsapp.net" }),
      {},
    );
    expect(message?.isGroup).toBe(false);
    expect(message?.chatId).toBe("919876543210@s.whatsapp.net");
  });

  it("carries a well-formed inbound image through", () => {
    const download = async () => Buffer.from("fake-jpeg-bytes");
    const message = toInboundMessage(fixture({ chatType: "image" }), {
      media: { type: "image", mimetype: "image/jpeg", buffer: download },
    });
    expect(message?.image?.mimeType).toBe("image/jpeg");
  });
});

describe("toInboundImage", () => {
  const download = async () => Buffer.from("fake-bytes");

  it("returns null for a non-image chatType, even with a media object present", () => {
    expect(
      toInboundImage("text", {
        media: { type: "image", mimetype: "image/jpeg", buffer: download },
      }),
    ).toBeNull();
  });

  it("maps every supported mimetype", () => {
    for (const mimetype of [
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
    ]) {
      const image = toInboundImage("image", {
        media: { type: "image", mimetype, buffer: download },
      });
      expect(image?.mimeType, mimetype).toBe(mimetype);
    }
  });

  it("drops (returns null for) an unsupported mimetype rather than casting it through", () => {
    expect(
      toInboundImage("image", {
        media: { type: "image", mimetype: "image/bmp", buffer: download },
      }),
    ).toBeNull();
  });

  it("drops a null mimetype", () => {
    expect(
      toInboundImage("image", {
        media: { type: "image", mimetype: null, buffer: download },
      }),
    ).toBeNull();
  });

  it("returns null when raw has no media field at all", () => {
    expect(toInboundImage("image", {})).toBeNull();
  });

  it("returns null when media.type isn't 'image' (e.g. a poll or contact media object)", () => {
    expect(
      toInboundImage("image", {
        media: { type: "poll", name: "x", options: [], selectableCount: 1 },
      }),
    ).toBeNull();
  });

  it("returns null when media has no buffer() function — a structurally malformed vendor payload", () => {
    expect(
      toInboundImage("image", {
        media: { type: "image", mimetype: "image/jpeg" },
      }),
    ).toBeNull();
  });

  it("never throws on a non-object raw payload", () => {
    expect(toInboundImage("image", null)).toBeNull();
    expect(toInboundImage("image", "not an object")).toBeNull();
    expect(toInboundImage("image", undefined)).toBeNull();
  });

  it("the returned download() actually calls through to the vendor's buffer()", async () => {
    const bytes = Buffer.from("hello");
    const image = toInboundImage("image", {
      media: {
        type: "image",
        mimetype: "image/png",
        buffer: async () => bytes,
      },
    });
    await expect(image?.download()).resolves.toBe(bytes);
  });
});
