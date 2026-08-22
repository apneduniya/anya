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

  it("refuses a @lid participant even when it is the value WhatsApp itself embedded on the wire", () => {
    // CORRECTED, 2026-08-22, after a follow-up review found this test's
    // original claim wrong. It argued that because quoteKey.participant is
    // captured directly from the wire rather than re-derived from this
    // codebase's own contact resolution, an unresolved @lid form must be safe
    // to pass through. That reasoning was never actually verified: zaileys'
    // own lid resolution only ever attaches a side-channel map used when
    // building a normalised context — it never mutates the raw message the
    // participant is read from, so quoteKey.participant can carry the exact
    // same unresolved @lid value the codebase's own prior incident produced.
    // A @lid participant still renders as an empty stub on every recipient's
    // client, so it is refused here the same way a missing one is.
    const lidQuote = {
      ...base,
      senderJid: toJid(lidHuman),
      quoteKey: { remoteJid: groupChatId, id: "3EB0LID", participant: lidHuman },
    };
    expect(resolveQuoteTarget(lidQuote)).toBeNull();
  });

  it("refuses an empty-string participant, not only a null one", () => {
    // Found in review, 2026-08-22: the restored check tested
    // `participant === null` but not `participant === ""`. normalise.ts's
    // `participant: participant ?? null` does not convert an empty string to
    // `null` (only `null`/`undefined` trigger that), unlike that same
    // function's `remoteJid`/`id` fields, which explicitly reject one via
    // `if (!remoteJid) return null` — an asymmetry across the same key's
    // three fields that let "" slip past both the null-check and the @lid
    // check below it. Now `!participant`, which catches both falsy forms in
    // one guard.
    const emptyParticipant = {
      ...base,
      quoteKey: { remoteJid: groupChatId, id: "3EB0EMPTY", participant: "" },
    };
    expect(resolveQuoteTarget(emptyParticipant)).toBeNull();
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
