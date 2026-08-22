import { describe, expect, it } from "vitest";
import {
  extractReadReceiptKey,
  extractRepliedToAccessor,
  toInboundAttachment,
  toInboundDelete,
  toInboundImage,
  toInboundMessage,
  toInboundVoiceNote,
  toMentionedJids,
  toMessageKind,
} from "./normalise.js";
import type { ParsedDeletePayload, ParsedMessageContext } from "./schema.js";
import { computeZaileysUniqueId } from "./unique-id.js";

/**
 * `toInboundMessage`'s third parameter is required, not defaulted (see that
 * function's own comment — a default would silently cover a future
 * production call site forgetting it, reopening the exact bug it exists to
 * close). Every call site in this file that isn't specifically testing the
 * lid-mention feature passes this — an explicit "we captured nothing,"
 * which degrades `isMentioned` to `ctx.isTagMe` alone, matching every one of
 * these tests' own pre-existing expectations exactly.
 */
const NO_SELF_IDENTITY = { jid: null, lid: null };

function fixture(overrides: Partial<ParsedMessageContext> = {}): ParsedMessageContext {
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
    mentions: [],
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
    expect(toMessageKind("some-future-kind-we-have-never-seen" as never)).toBe("unsupported");
  });
});

describe("toInboundMessage", () => {
  it("maps roomId to chatId, not the vendor's chatId field (which is a message id, not a chat id)", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.chatId).toBe("120363012345678901@g.us");
  });

  it("maps uniqueId to our provider message id, not the vendor's chatId field", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.id).toBe("hash-abc123");
  });

  it("maps senderId to a branded senderJid", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.senderJid).toBe("919876543210@s.whatsapp.net");
  });

  it("maps isTagMe to isMentioned without making any decision from it", () => {
    expect(toInboundMessage(fixture({ isTagMe: true }), {}, NO_SELF_IDENTITY)?.isMentioned).toBe(
      true,
    );
    expect(toInboundMessage(fixture({ isTagMe: false }), {}, NO_SELF_IDENTITY)?.isMentioned).toBe(
      false,
    );
  });

  describe("isMentioned — @lid self-mention detection (plan 0009, real production incident)", () => {
    const SELF_JID = "916290501098:2@s.whatsapp.net";
    const SELF_LID = "196001486884935@lid";
    const SELF_IDENTITY = { jid: SELF_JID, lid: SELF_LID };

    it("scenario 1 — a @lid mention of Anya's own identity is detected even though isTagMe (phone-JID-only) misses it — the real reported bug", () => {
      const message = toInboundMessage(
        fixture({ isTagMe: false, mentions: [SELF_LID] }),
        {},
        SELF_IDENTITY,
      );
      expect(message?.isMentioned).toBe(true);
    });

    it("scenario 2 — a phone-JID mention with a device suffix Anya's own selfJid carries still matches — normalization within one address space, not a cross-space translation", () => {
      // The mention itself has no device suffix (the common real shape), but
      // our own captured selfJid does (SELF_JID above) — this is exactly the
      // case a bare, un-normalized string comparison would miss.
      const message = toInboundMessage(
        fixture({ isTagMe: false, mentions: ["916290501098@s.whatsapp.net"] }),
        {},
        SELF_IDENTITY,
      );
      expect(message?.isMentioned).toBe(true);
    });

    it("scenario 2b — already-true isTagMe (the existing correct phone-JID case) keeps working, never regressed by the OR", () => {
      const message = toInboundMessage(
        fixture({ isTagMe: true, mentions: ["916290501098@s.whatsapp.net"] }),
        {},
        SELF_IDENTITY,
      );
      expect(message?.isMentioned).toBe(true);
    });

    it("scenario 3 — mentioning a different real person, not Anya at all, stays false — the fix is additive, never a false positive", () => {
      const message = toInboundMessage(
        fixture({ isTagMe: false, mentions: ["183261976379619@lid"] }),
        {},
        SELF_IDENTITY,
      );
      expect(message?.isMentioned).toBe(false);
    });

    it("scenario 4 — mentioning both Anya (via lid) and someone else in the same message: isMentioned is true, and mentionedJids still carries both raw entries unchanged", () => {
      const message = toInboundMessage(
        fixture({ isTagMe: false, mentions: [SELF_LID, "183261976379619@lid"] }),
        {},
        SELF_IDENTITY,
      );
      expect(message?.isMentioned).toBe(true);
      expect(message?.mentionedJids).toEqual([SELF_LID, "183261976379619@lid"]);
    });

    it("scenario 5 — selfLid capture failed/absent: degrades to isTagMe alone, never throws", () => {
      const noLid = { jid: SELF_JID, lid: null };
      expect(
        toInboundMessage(fixture({ isTagMe: false, mentions: [SELF_LID] }), {}, noLid)?.isMentioned,
      ).toBe(false);
      expect(
        toInboundMessage(fixture({ isTagMe: true, mentions: [] }), {}, noLid)?.isMentioned,
      ).toBe(true);
    });

    it("scenario 6 — the real observed production shape: baileys' own me.lid carries a device suffix, an ordinary mention doesn't", () => {
      // Confirmed live, the first production connect after this fix shipped:
      // selfLid arrived as "196001486884935:2@lid", not the bare form this
      // describe block's own SELF_LID constant uses. A pre-deploy sample of
      // *other* people's senderLid/group_participants/mention values never
      // showed a suffix — this is specifically about our own connecting
      // device's own lid, which is why it needed its own regression case
      // rather than being assumed covered by scenario 1.
      const suffixedSelfIdentity = { jid: SELF_JID, lid: "196001486884935:2@lid" };
      const message = toInboundMessage(
        fixture({ isTagMe: false, mentions: ["196001486884935@lid"] }),
        {},
        suffixedSelfIdentity,
      );
      expect(message?.isMentioned).toBe(true);
    });
  });

  it("maps isPrefix to isCommand without making any decision from it", () => {
    expect(toInboundMessage(fixture({ isPrefix: true }), {}, NO_SELF_IDENTITY)?.isCommand).toBe(
      true,
    );
    expect(toInboundMessage(fixture({ isPrefix: false }), {}, NO_SELF_IDENTITY)?.isCommand).toBe(
      false,
    );
  });

  it("maps an empty text string to null rather than an empty string", () => {
    const message = toInboundMessage(fixture({ text: "" }), {}, NO_SELF_IDENTITY);
    expect(message?.text).toBeNull();
  });

  it("preserves non-empty text", () => {
    const message = toInboundMessage(fixture({ text: "hello" }), {}, NO_SELF_IDENTITY);
    expect(message?.text).toBe("hello");
  });

  it("converts the epoch-ms timestamp to a Date", () => {
    const message = toInboundMessage(
      fixture({ timestamp: 1_755_000_000_000 }),
      {},
      NO_SELF_IDENTITY,
    );
    expect(message?.sentAt).toEqual(new Date(1_755_000_000_000));
  });

  it("carries the raw payload through untouched — sanitisation happens later, in repository.ts", () => {
    const raw = { text: "hello group", isForwarded: false };
    const message = toInboundMessage(fixture(), raw, NO_SELF_IDENTITY);
    expect(message?.raw).toBe(raw);
  });

  it("returns null when roomId is unresolvable, rather than fabricating a chat id", () => {
    expect(toInboundMessage(fixture({ roomId: null }), {}, NO_SELF_IDENTITY)).toBeNull();
  });

  it("throws on a structurally invalid senderId rather than silently passing it through", () => {
    expect(() =>
      toInboundMessage(fixture({ senderId: "not-a-jid" }), {}, NO_SELF_IDENTITY),
    ).toThrow(/not a recognised WhatsApp JID/);
  });

  it("maps a DM context (isGroup false, roomId is the peer's JID) the same way as a group", () => {
    const message = toInboundMessage(
      fixture({ isGroup: false, roomId: "919876543210@s.whatsapp.net" }),
      {},
      NO_SELF_IDENTITY,
    );
    expect(message?.isGroup).toBe(false);
    expect(message?.chatId).toBe("919876543210@s.whatsapp.net");
  });

  it("carries a well-formed inbound image through", () => {
    const download = async () => Buffer.from("fake-jpeg-bytes");
    const message = toInboundMessage(
      fixture({ chatType: "image" }),
      {
        media: { type: "image", mimetype: "image/jpeg", buffer: download },
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.image?.mimeType).toBe("image/jpeg");
  });

  it("maps mentions to mentionedJids", () => {
    const message = toInboundMessage(
      fixture({
        mentions: ["919876543210@s.whatsapp.net", "919000000001@s.whatsapp.net"],
      }),
      {},
      NO_SELF_IDENTITY,
    );
    expect(message?.mentionedJids).toEqual([
      "919876543210@s.whatsapp.net",
      "919000000001@s.whatsapp.net",
    ]);
  });

  it("defaults mentionedJids to an empty array when nobody was tagged", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.mentionedJids).toEqual([]);
  });

  it("is null for a raw context with no callable replied function", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.repliedTo).toBeNull();
  });

  it("carries a callable repliedTo accessor when the raw context has one", async () => {
    const message = toInboundMessage(
      fixture(),
      {
        replied: async () => ({ isFromMe: true, text: "Anya's earlier reply" }),
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.repliedTo).not.toBeNull();
    // `quoteKey: null` — this fixture's resolved context has no callable
    // `.message()`, so there is no real key to extract (see
    // `extractRepliedToAccessor`'s own dedicated describe block below for
    // the case where one is present).
    await expect(message?.repliedTo?.()).resolves.toEqual({
      isFromMe: true,
      text: "Anya's earlier reply",
      quoteKey: null,
    });
  });
});

describe("toMentionedJids", () => {
  it("maps every raw string through toJid", () => {
    expect(toMentionedJids(["919876543210@s.whatsapp.net", "919000000001@s.whatsapp.net"])).toEqual(
      ["919876543210@s.whatsapp.net", "919000000001@s.whatsapp.net"],
    );
  });

  it("drops (rather than throws on) an entry that isn't a recognised JID", () => {
    expect(toMentionedJids(["919876543210@s.whatsapp.net", "not-a-jid"])).toEqual([
      "919876543210@s.whatsapp.net",
    ]);
  });

  it("returns an empty array for an empty input", () => {
    expect(toMentionedJids([])).toEqual([]);
  });
});

describe("extractRepliedToAccessor", () => {
  it("returns null when the raw context has no replied function at all", () => {
    expect(extractRepliedToAccessor({})).toBeNull();
    expect(extractRepliedToAccessor(null)).toBeNull();
    expect(extractRepliedToAccessor("not an object")).toBeNull();
  });

  it("resolves null when replied() itself resolves null (not actually a reply)", async () => {
    const accessor = extractRepliedToAccessor({
      replied: async () => null,
    });
    await expect(accessor?.()).resolves.toBeNull();
  });

  it("resolves the parsed shape when replied() resolves a well-formed quoted context", async () => {
    const accessor = extractRepliedToAccessor({
      replied: async () => ({ isFromMe: false, text: "the original message" }),
    });
    // `quoteKey: null` — no callable `.message()` on this resolved shape, so
    // there is nothing for `extractReadReceiptKey` to pull a real key from.
    await expect(accessor?.()).resolves.toEqual({
      isFromMe: false,
      text: "the original message",
      quoteKey: null,
    });
  });

  it("normalises an empty quoted text to null, same convention as the outer message's own text", async () => {
    const accessor = extractRepliedToAccessor({
      replied: async () => ({ isFromMe: false, text: "" }),
    });
    await expect(accessor?.()).resolves.toEqual({
      isFromMe: false,
      text: null,
      quoteKey: null,
    });
  });

  it("resolves null (degrades safely) when replied() resolves a structurally malformed shape", async () => {
    const accessor = extractRepliedToAccessor({
      replied: async () => ({ isFromMe: "not-a-boolean" }),
    });
    await expect(accessor?.()).resolves.toBeNull();
  });

  /**
   * Plan 0007 scenario 19: this is the real key a caller needs to correlate
   * against `messages.quoteKey` before trusting `isFromMe`/`text` above —
   * see `transport/repository.ts`'s `resolveGenuineReplyAuthorship`.
   * `resolved` here is `MessageContext`-shaped, same as an ordinary inbound
   * one, so `extractReadReceiptKey` (already covered by its own describe
   * block) is reused as-is rather than duplicated.
   */
  it("populates quoteKey from the resolved context's own real message key", async () => {
    const accessor = extractRepliedToAccessor({
      replied: async () => ({
        isFromMe: false,
        text: "the original message",
        message: () => ({
          key: {
            remoteJid: "999@g.us",
            id: "real-wa-id",
            participant: "919000000000@s.whatsapp.net",
          },
        }),
      }),
    });
    await expect(accessor?.()).resolves.toEqual({
      isFromMe: false,
      text: "the original message",
      quoteKey: {
        remoteJid: "999@g.us",
        id: "real-wa-id",
        participant: "919000000000@s.whatsapp.net",
      },
    });
  });
});

function deleteFixture(overrides: Partial<ParsedDeletePayload> = {}): ParsedDeletePayload {
  return {
    key: {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    },
    deletedFor: "everyone",
    sender: { jid: "919876543210@s.whatsapp.net" },
    timestamp: 1_755_000_000_000,
    ...overrides,
  };
}

describe("toInboundDelete", () => {
  it("computes providerMessageId the same way toInboundMessage's uniqueId would have been computed for the original message", () => {
    const event = toInboundDelete(deleteFixture());
    expect(event?.providerMessageId).toBe(
      computeZaileysUniqueId({
        remoteJid: "120363012345678901@g.us",
        id: "3EB0ABC123",
        fromMe: false,
      }),
    );
  });

  it("maps key.remoteJid to chatId", () => {
    const event = toInboundDelete(deleteFixture());
    expect(event?.chatId).toBe("120363012345678901@g.us");
  });

  it("maps sender.jid to deletedByJid — not necessarily the original message's own sender", () => {
    const event = toInboundDelete(
      deleteFixture({ sender: { jid: "911111111111@s.whatsapp.net" } }),
    );
    expect(event?.deletedByJid).toBe("911111111111@s.whatsapp.net");
  });

  it("returns null for a 'me'-only delete — never reaches a caller as a real retraction", () => {
    expect(toInboundDelete(deleteFixture({ deletedFor: "me" }))).toBeNull();
  });

  it("returns null when key.remoteJid is unresolvable, rather than fabricating a chat id", () => {
    expect(
      toInboundDelete(
        deleteFixture({
          key: { remoteJid: null, id: "3EB0ABC123", fromMe: false },
        }),
      ),
    ).toBeNull();
  });

  it("returns null when key.id is unresolvable", () => {
    expect(
      toInboundDelete(
        deleteFixture({
          key: {
            remoteJid: "120363012345678901@g.us",
            id: null,
            fromMe: false,
          },
        }),
      ),
    ).toBeNull();
  });

  it("throws on a structurally invalid sender jid rather than silently passing it through", () => {
    expect(() => toInboundDelete(deleteFixture({ sender: { jid: "not-a-jid" } }))).toThrow(
      /not a recognised WhatsApp JID/,
    );
  });

  it("converts the epoch-ms timestamp to a Date", () => {
    const event = toInboundDelete(deleteFixture({ timestamp: 1_755_000_000_000 }));
    expect(event?.deletedAt).toEqual(new Date(1_755_000_000_000));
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
    for (const mimetype of ["image/jpeg", "image/png", "image/gif", "image/webp"]) {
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

describe("toInboundVoiceNote", () => {
  const download = async () => Buffer.from("fake-ogg-bytes");

  it("carries a real ptt voice note through", () => {
    const voiceNote = toInboundVoiceNote("audio", {
      media: {
        type: "audio",
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
        buffer: download,
      },
    });
    expect(voiceNote?.mimeType).toBe("audio/ogg; codecs=opus");
  });

  it("returns null for a shared (non-ptt) audio file — same kind, different ptt flag", () => {
    expect(
      toInboundVoiceNote("audio", {
        media: {
          type: "audio",
          mimetype: "audio/mpeg",
          ptt: false,
          buffer: download,
        },
      }),
    ).toBeNull();
  });

  it("returns null for a non-audio chatType, even with ptt: true present", () => {
    expect(
      toInboundVoiceNote("text", {
        media: {
          type: "audio",
          mimetype: "audio/ogg",
          ptt: true,
          buffer: download,
        },
      }),
    ).toBeNull();
  });

  it("falls back to WhatsApp's own known ptt mimetype when the vendor reports null", () => {
    const voiceNote = toInboundVoiceNote("audio", {
      media: { type: "audio", mimetype: null, ptt: true, buffer: download },
    });
    expect(voiceNote?.mimeType).toBe("audio/ogg; codecs=opus");
  });

  it("also falls back for an empty-string vendor mimetype, not just null", () => {
    const voiceNote = toInboundVoiceNote("audio", {
      media: { type: "audio", mimetype: "", ptt: true, buffer: download },
    });
    expect(voiceNote?.mimeType).toBe("audio/ogg; codecs=opus");
  });

  it("carries fileSize through as sizeBytes when the vendor provides it", () => {
    const voiceNote = toInboundVoiceNote("audio", {
      media: {
        type: "audio",
        mimetype: "audio/ogg",
        ptt: true,
        fileSize: 54321,
        buffer: download,
      },
    });
    expect(voiceNote?.sizeBytes).toBe(54321);
  });

  it("defaults sizeBytes to null when the vendor omits fileSize", () => {
    const voiceNote = toInboundVoiceNote("audio", {
      media: {
        type: "audio",
        mimetype: "audio/ogg",
        ptt: true,
        buffer: download,
      },
    });
    expect(voiceNote?.sizeBytes).toBeNull();
  });

  it("returns null when raw has no media field, or isn't an object, rather than throwing", () => {
    expect(toInboundVoiceNote("audio", {})).toBeNull();
    expect(toInboundVoiceNote("audio", null)).toBeNull();
    expect(toInboundVoiceNote("audio", "not an object")).toBeNull();
  });

  it("returns null when media has no buffer() function", () => {
    expect(
      toInboundVoiceNote("audio", {
        media: { type: "audio", mimetype: "audio/ogg", ptt: true },
      }),
    ).toBeNull();
  });

  it("the returned download() calls through to the vendor's buffer()", async () => {
    const bytes = Buffer.from("ogg opus bytes");
    const voiceNote = toInboundVoiceNote("audio", {
      media: {
        type: "audio",
        mimetype: "audio/ogg",
        ptt: true,
        buffer: async () => bytes,
      },
    });
    await expect(voiceNote?.download()).resolves.toBe(bytes);
  });
});

describe("toInboundMessage — voiceNote field", () => {
  it("carries a well-formed ptt voice note through", () => {
    const message = toInboundMessage(
      fixture({ chatType: "audio" }),
      {
        media: {
          type: "audio",
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
          buffer: async () => Buffer.from("ogg bytes"),
        },
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.voiceNote?.mimeType).toBe("audio/ogg; codecs=opus");
    // Still generically archivable through `attachment`, independently:
    expect(message?.attachment?.kind).toBe("audio");
  });

  it("is null for a shared (non-ptt) audio file, even though attachment still carries it", () => {
    const message = toInboundMessage(
      fixture({ chatType: "audio" }),
      {
        media: {
          type: "audio",
          mimetype: "audio/mpeg",
          ptt: false,
          buffer: async () => Buffer.from("mp3 bytes"),
        },
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.voiceNote).toBeNull();
    expect(message?.attachment?.kind).toBe("audio");
  });

  it("is null for a text message with no media", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.voiceNote).toBeNull();
  });
});

describe("toInboundAttachment", () => {
  const download = async () => Buffer.from("fake-bytes");

  it("maps every attachment kind, not just image", () => {
    for (const kind of ["image", "video", "audio", "document", "sticker"] as const) {
      const attachment = toInboundAttachment({
        media: {
          type: kind,
          mimetype: "application/octet-stream",
          buffer: download,
        },
      });
      expect(attachment?.kind, kind).toBe(kind);
    }
  });

  it("accepts any non-blank mimetype, not a fixed allowlist (unlike toInboundImage)", () => {
    const attachment = toInboundAttachment({
      media: {
        type: "document",
        mimetype: "application/pdf",
        buffer: download,
      },
    });
    expect(attachment?.mimeType).toBe("application/pdf");
  });

  it("carries fileName and fileSize through when the vendor provides them", () => {
    const attachment = toInboundAttachment({
      media: {
        type: "document",
        mimetype: "application/pdf",
        fileName: "poster.pdf",
        fileSize: 12345,
        buffer: download,
      },
    });
    expect(attachment?.fileName).toBe("poster.pdf");
    expect(attachment?.fileSize).toBe(12345);
  });

  it("defaults fileName and fileSize to null when the vendor omits them", () => {
    const attachment = toInboundAttachment({
      media: { type: "sticker", mimetype: "image/webp", buffer: download },
    });
    expect(attachment?.fileName).toBeNull();
    expect(attachment?.fileSize).toBeNull();
  });

  it("returns null for a media kind this codebase doesn't model (e.g. a poll)", () => {
    expect(
      toInboundAttachment({
        media: { type: "poll", name: "x", options: [], selectableCount: 1 },
      }),
    ).toBeNull();
  });

  it("returns null for a null or blank mimetype", () => {
    expect(
      toInboundAttachment({
        media: { type: "video", mimetype: null, buffer: download },
      }),
    ).toBeNull();
    expect(
      toInboundAttachment({
        media: { type: "video", mimetype: "", buffer: download },
      }),
    ).toBeNull();
  });

  it("returns null when raw has no media field, or isn't an object, rather than throwing", () => {
    expect(toInboundAttachment({})).toBeNull();
    expect(toInboundAttachment(null)).toBeNull();
    expect(toInboundAttachment("not an object")).toBeNull();
    expect(toInboundAttachment(undefined)).toBeNull();
  });

  it("returns null when media has no buffer() function", () => {
    expect(
      toInboundAttachment({
        media: { type: "image", mimetype: "image/jpeg" },
      }),
    ).toBeNull();
  });

  it("is independent of image's supported-mimetype allowlist — an unsupported-for-vision image mimetype still produces a generalized attachment", () => {
    const attachment = toInboundAttachment({
      media: { type: "image", mimetype: "image/bmp", buffer: download },
    });
    expect(attachment?.mimeType).toBe("image/bmp");
    // Meanwhile toInboundImage (the vision-specific path) drops it, by design:
    expect(
      toInboundImage("image", {
        media: { type: "image", mimetype: "image/bmp", buffer: download },
      }),
    ).toBeNull();
  });

  it("the returned download() calls through to the vendor's buffer(), independently of any InboundImage on the same raw payload", async () => {
    const bytes = Buffer.from("attachment bytes");
    const raw = {
      media: {
        type: "image" as const,
        mimetype: "image/jpeg",
        buffer: async () => bytes,
      },
    };
    const attachment = toInboundAttachment(raw);
    const image = toInboundImage("image", raw);
    await expect(attachment?.download()).resolves.toBe(bytes);
    await expect(image?.download()).resolves.toBe(bytes);
  });
});

describe("toInboundMessage — attachment field", () => {
  it("carries a well-formed inbound document attachment through", () => {
    const message = toInboundMessage(
      fixture({ chatType: "document" }),
      {
        media: {
          type: "document",
          mimetype: "application/pdf",
          fileName: "poster.pdf",
          buffer: async () => Buffer.from("pdf bytes"),
        },
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.attachment?.kind).toBe("document");
    expect(message?.attachment?.mimeType).toBe("application/pdf");
  });

  it("is null for a text message with no media", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.attachment).toBeNull();
  });
});

describe("extractReadReceiptKey", () => {
  // `raw` is always the *original* MessageContext instance zaileys hands
  // `client.on("message", ...)` — its real key lives behind a `message()`
  // method (Baileys' own `WAMessage.key`), never a plain top-level `.key`
  // field. Every fixture below reflects that real shape; see this
  // function's own doc comment for the live bug this shape mismatch caused.
  it("extracts remoteJid/id via message().key for a well-formed DM, with a null participant", () => {
    const key = extractReadReceiptKey({
      message: () => ({
        key: {
          remoteJid: "919876543210@s.whatsapp.net",
          id: "3EB0ABC123",
          fromMe: false,
        },
      }),
    });
    expect(key).toEqual({
      remoteJid: "919876543210@s.whatsapp.net",
      id: "3EB0ABC123",
      participant: null,
    });
  });

  it("carries a group message's participant through", () => {
    const key = extractReadReceiptKey({
      message: () => ({
        key: {
          remoteJid: "120363012345678901@g.us",
          id: "3EB0ABC123",
          fromMe: false,
          participant: "919876543210@s.whatsapp.net",
        },
      }),
    });
    expect(key?.participant).toBe("919876543210@s.whatsapp.net");
  });

  it("is null when raw isn't an object", () => {
    expect(extractReadReceiptKey(null)).toBeNull();
    expect(extractReadReceiptKey("not an object")).toBeNull();
  });

  it("is null when raw has no message() method at all", () => {
    expect(extractReadReceiptKey({})).toBeNull();
  });

  it("is null when message() isn't a function", () => {
    expect(extractReadReceiptKey({ message: "not a function" })).toBeNull();
  });

  it("is null when message() returns something with no resolvable key", () => {
    expect(extractReadReceiptKey({ message: () => ({}) })).toBeNull();
  });

  it("is null when key.remoteJid or key.id is missing or empty", () => {
    expect(extractReadReceiptKey({ message: () => ({ key: { id: "3EB0ABC123" } }) })).toBeNull();
    expect(
      extractReadReceiptKey({
        message: () => ({ key: { remoteJid: "919876543210@s.whatsapp.net" } }),
      }),
    ).toBeNull();
    expect(
      extractReadReceiptKey({
        message: () => ({ key: { remoteJid: "", id: "3EB0ABC123" } }),
      }),
    ).toBeNull();
  });
});

describe("toInboundMessage — readReceiptKey field", () => {
  it("carries a well-formed key through from raw.message().key", () => {
    const message = toInboundMessage(
      fixture(),
      {
        message: () => ({
          key: {
            remoteJid: "120363012345678901@g.us",
            id: "3EB0ABC123",
            fromMe: false,
          },
        }),
      },
      NO_SELF_IDENTITY,
    );
    expect(message?.readReceiptKey).toEqual({
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      participant: null,
    });
  });

  it("is null when the raw payload carries no resolvable key", () => {
    const message = toInboundMessage(fixture(), {}, NO_SELF_IDENTITY);
    expect(message?.readReceiptKey).toBeNull();
  });
});
