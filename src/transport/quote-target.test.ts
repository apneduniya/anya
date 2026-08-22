import { describe, expect, it } from "vitest";
import { resolveQuoteTarget } from "./quote-target.js";
import { ANYA_CONTACT_JID } from "./repository.js";
import { toJid } from "./jid.js";

/**
 * One test per row of plan 0007's scenario matrix (§4), plus the fixes from
 * §8 after two adversarial reviews. `resolveQuoteTarget` reads `quoteKey`
 * now, not `providerMessageId` — a real WhatsApp key captured at ingestion,
 * not a value derived from it — and `fromMe` is asserted as its own field
 * rather than inferred from whether an author JID happens to be null.
 */
const groupChatId = toJid("120363331133010350@g.us");
const dmChatId = toJid("918017806837@s.whatsapp.net");
const human = toJid("919876500011@s.whatsapp.net");
const lidHuman = "214905122334455@lid";

const base = {
  senderJid: human,
  isGroup: true,
  retractedAt: null,
  quoteKey: { remoteJid: groupChatId, id: "3EB0ABC123", participant: human },
  body: "who booked the venue?",
};

describe("resolveQuoteTarget", () => {
  it("resolves a recent human message in a group, carrying the real key and text", () => {
    expect(resolveQuoteTarget(base)).toEqual({
      remoteJid: groupChatId,
      id: "3EB0ABC123",
      fromMe: false,
      participant: human,
      text: "who booked the venue?",
    });
  });

  it("returns null with no captured key — the row exists but was never made addressable", () => {
    // A real, allowed state: some message kinds carry no readReceiptKey, and
    // every row that predates this column has quoteKey: null.
    expect(resolveQuoteTarget({ ...base, quoteKey: null })).toBeNull();
  });

  it("refuses a retracted message", () => {
    // Withdrawn deliberately; quoting renders a stub and reacting draws
    // attention back to it.
    expect(resolveQuoteTarget({ ...base, retractedAt: new Date() })).toBeNull();
  });

  it("checks retraction before authorship, so a retracted own-message is still refused", () => {
    expect(
      resolveQuoteTarget({
        ...base,
        senderJid: ANYA_CONTACT_JID,
        retractedAt: new Date(),
      }),
    ).toBeNull();
  });

  it("sets fromMe: true for Anya's own group message, and omits participant", () => {
    // baileys resolves fromMe: true to its own connected identity regardless
    // of participant, so passing one here would be inert — resolveQuoteTarget
    // never does.
    const own = {
      ...base,
      senderJid: ANYA_CONTACT_JID,
      quoteKey: { remoteJid: groupChatId, id: "3EB0OWN", participant: null },
    };
    expect(resolveQuoteTarget(own)).toEqual({
      remoteJid: groupChatId,
      id: "3EB0OWN",
      fromMe: true,
      participant: null,
      text: "who booked the venue?",
    });
  });

  it("still uses the participant WhatsApp itself embedded, even if it is a @lid pseudonym", () => {
    // Unlike the OLD design, this participant is authoritative wire data
    // captured at the moment the message arrived — not a value re-derived
    // from this codebase's own (possibly stale) contact resolution — so
    // there is no reason to refuse it: WhatsApp's own protocol accepts a
    // @lid-form participant natively.
    const lidQuote = {
      ...base,
      senderJid: toJid(lidHuman),
      quoteKey: { remoteJid: groupChatId, id: "3EB0LID", participant: lidHuman },
    };
    expect(resolveQuoteTarget(lidQuote)).toEqual({
      remoteJid: groupChatId,
      id: "3EB0LID",
      fromMe: false,
      participant: lidHuman,
      text: "who booked the venue?",
    });
  });

  it("refuses a group quote of someone else's message with no participant on the key", () => {
    // Not expected in practice (WhatsApp always includes one on a group
    // message), but a key claiming to be a group quote with none renders as
    // an empty stub — decline rather than send a key known to be incomplete.
    const noParticipant = {
      ...base,
      quoteKey: { remoteJid: groupChatId, id: "3EB0NOP", participant: null },
    };
    expect(resolveQuoteTarget(noParticipant)).toBeNull();
  });

  it("needs no participant in a DM, where two parties make the key unambiguous", () => {
    for (const senderJid of [human, ANYA_CONTACT_JID]) {
      const dm = {
        ...base,
        isGroup: false,
        senderJid,
        quoteKey: { remoteJid: dmChatId, id: "3EB0DM", participant: null },
      };
      expect(resolveQuoteTarget(dm)).toEqual({
        remoteJid: dmChatId,
        id: "3EB0DM",
        fromMe: senderJid === ANYA_CONTACT_JID,
        participant: null,
        text: "who booked the venue?",
      });
    }
  });

  it("carries the row's text through unchanged, including empty (a media-only quoted message)", () => {
    // A quoted image/poll/voice-note with no caption: the send path hydrates
    // this into a minimal `{ conversation: "" }` stub rather than crashing —
    // see toQuotedMessage's own doc comment — a cosmetic blank preview, not an
    // error (plan 0007 scenario 18).
    expect(resolveQuoteTarget({ ...base, body: "" })?.text).toBe("");
  });
});
