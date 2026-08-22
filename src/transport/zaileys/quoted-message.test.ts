import { describe, expect, it } from "vitest";
import { toQuotedMessage } from "./index.js";
import { toJid } from "../jid.js";

/**
 * The vendor-side half of plan 0007's scenario matrix: `resolveQuoteTarget`
 * (in `quote-target.test.ts`) decides *whether* and *how* a message is
 * addressable; this decides whether `reply()` gets something it can actually
 * use.
 *
 * Rewritten 2026-08-21 alongside `toQuotedMessage` itself. The previous
 * version (`toWaMessageKey`) built a bare key and asserted it directly —
 * exactly the shape that crashed every quoted send in production, because
 * nothing here or in the contract suite ever fed the result to a real
 * `reply()` call. These tests assert the FULL object `reply()` receives,
 * including the `message` stub whose absence was the actual bug.
 */
const group = toJid("120363331133010350@g.us");
const dm = toJid("918017806837@s.whatsapp.net");
const author = toJid("919876500011@s.whatsapp.net");

describe("toQuotedMessage", () => {
  it("carries the participant when quoting someone else in a group", () => {
    const quoted = toQuotedMessage({
      remoteJid: group,
      id: "3EB0A",
      fromMe: false,
      participant: author,
      text: "who booked the venue?",
    });
    expect(quoted.key).toEqual({
      remoteJid: group,
      id: "3EB0A",
      fromMe: false,
      participant: author,
    });
  });

  it("omits participant for a self-quote — baileys substitutes its own connected identity", () => {
    const quoted = toQuotedMessage({
      remoteJid: group,
      id: "3EB0B",
      fromMe: true,
      participant: null,
      text: "3 tasks are open",
    });
    expect(quoted.key).toEqual({ remoteJid: group, id: "3EB0B", fromMe: true });
    expect(quoted.key).not.toHaveProperty("participant");
  });

  it("omits participant in a DM, where two parties make the key unambiguous", () => {
    const quoted = toQuotedMessage({
      remoteJid: dm,
      id: "3EB0D",
      fromMe: false,
      participant: null,
      text: "yes please",
    });
    expect(quoted.key).toEqual({ remoteJid: dm, id: "3EB0D", fromMe: false });
    expect(quoted.key).not.toHaveProperty("participant");
  });

  it("always includes a message stub — this is the fix for the fatal pre-network crash", () => {
    // zaileys' reply() dispatches on `"key" in e`: an object with a `.key`
    // property is used whole, so `message` here is what actually reaches
    // baileys instead of being dropped the way a bare key was. Without it,
    // baileys' generateWAMessageFromContent throws before relayMessage is
    // ever called — confirmed by running baileys directly.
    const quoted = toQuotedMessage({
      remoteJid: group,
      id: "3EB0C",
      fromMe: false,
      participant: author,
      text: "anything",
    });
    expect(quoted).toHaveProperty("key");
    expect(quoted).toHaveProperty("message");
    expect(quoted.message).toEqual({ conversation: "anything" });
  });

  it("hydrates an empty-string stub for a media-only quoted message, without special-casing it", () => {
    // getContentType only checks for the PRESENCE of a `conversation` key, not
    // whether its value is truthy, so this does not need its own branch —
    // asserted here so a future "helpful" empty-string guard doesn't get
    // added believing one is required.
    const quoted = toQuotedMessage({
      remoteJid: group,
      id: "3EB0E",
      fromMe: false,
      participant: author,
      text: "",
    });
    expect(quoted.message).toEqual({ conversation: "" });
  });
});
