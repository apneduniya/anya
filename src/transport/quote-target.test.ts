import { describe, expect, it } from "vitest";
import { resolveQuoteTarget } from "./quote-target.js";
import { ANYA_CONTACT_JID } from "./repository.js";
import { toJid } from "./jid.js";

/**
 * One test per row of plan 0007's scenario matrix. Every `null` here is a real
 * state a live deployment reaches, and the contract callers depend on is that
 * `null` means "send unquoted", never "throw".
 */
const human = toJid("919876500011@s.whatsapp.net");
const base = {
  chatId: toJid("120363331133010350@g.us"),
  providerMessageId: "3EB0ABC123",
  senderJid: human,
  isGroup: true,
  retractedAt: null,
};

describe("resolveQuoteTarget", () => {
  it("resolves a recent human message in a group, naming the author", () => {
    expect(resolveQuoteTarget(base)).toEqual({
      providerMessageId: "3EB0ABC123",
      authorJid: human,
      isGroup: true,
    });
  });

  it("returns null with no provider id — the row exists but cannot be addressed", () => {
    expect(resolveQuoteTarget({ ...base, providerMessageId: null })).toBeNull();
  });

  it("refuses a retracted message", () => {
    // Withdrawn deliberately; quoting renders a stub and reacting draws
    // attention back to it.
    expect(resolveQuoteTarget({ ...base, retractedAt: new Date() })).toBeNull();
  });

  it("refuses a @lid pseudonym rather than building a well-formed wrong key", () => {
    const lid = { ...base, senderJid: toJid("214905122334455@lid") };
    expect(resolveQuoteTarget(lid)).toBeNull();
  });

  it("defers the author to the adapter for Anya's own group message", () => {
    // The DB stores the synthetic ANYA_CONTACT_JID, not her real JID, so `null`
    // is the port telling the adapter to substitute its connected identity.
    const own = { ...base, senderJid: ANYA_CONTACT_JID };
    expect(resolveQuoteTarget(own)).toEqual({
      providerMessageId: "3EB0ABC123",
      authorJid: null,
      isGroup: true,
    });
  });

  it("needs no author in a DM, where two parties make the key unambiguous", () => {
    for (const senderJid of [human, ANYA_CONTACT_JID]) {
      expect(resolveQuoteTarget({ ...base, isGroup: false, senderJid })).toEqual({
        providerMessageId: "3EB0ABC123",
        authorJid: null,
        isGroup: false,
      });
    }
  });

  it("checks retraction before authorship, so a retracted own-message is still refused", () => {
    const retractedOwn = {
      ...base,
      senderJid: ANYA_CONTACT_JID,
      retractedAt: new Date(),
    };
    expect(resolveQuoteTarget(retractedOwn)).toBeNull();
  });

  it("checks the provider id before everything else", () => {
    // A row can be unquotable for several reasons at once; the earliest gate
    // wins and none of them may throw.
    expect(
      resolveQuoteTarget({
        ...base,
        providerMessageId: null,
        retractedAt: new Date(),
        senderJid: toJid("214905122334455@lid"),
      }),
    ).toBeNull();
  });
});
