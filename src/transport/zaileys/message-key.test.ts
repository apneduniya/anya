import { describe, expect, it } from "vitest";
import { toWaMessageKey } from "./index.js";
import { toJid } from "../jid.js";

/**
 * The vendor-side half of plan 0007's scenario matrix: `resolveQuoteTarget`
 * decides *whether* a message is addressable, this decides whether a complete
 * key can be built for it. Both must be able to answer "no" without throwing.
 */
const group = toJid("120363331133010350@g.us");
const dm = toJid("918017806837@s.whatsapp.net");
const author = toJid("919876500011@s.whatsapp.net");
const self = "916290501098:2@s.whatsapp.net";

describe("toWaMessageKey", () => {
  it("names the participant when quoting someone else in a group", () => {
    const key = toWaMessageKey(
      { providerMessageId: "3EB0A", authorJid: author, isGroup: true },
      group,
      self,
    );
    expect(key).toEqual({
      remoteJid: group,
      id: "3EB0A",
      fromMe: false,
      participant: author,
    });
  });

  it("substitutes the connected identity when Anya is the quoted author", () => {
    // authorJid: null is the port saying "you are the author" — the DB holds a
    // synthetic JID, so only the transport can fill this in.
    const key = toWaMessageKey(
      { providerMessageId: "3EB0B", authorJid: null, isGroup: true },
      group,
      self,
    );
    expect(key).toEqual({
      remoteJid: group,
      id: "3EB0B",
      fromMe: true,
      participant: self,
    });
  });

  it("returns null for an own-message group quote before the transport has connected", () => {
    // Defensive: `send` refuses while disconnected, so this should be
    // unreachable. A key missing `participant` renders as an empty stub on
    // every recipient's client, which is silent wrongness worth a branch.
    expect(
      toWaMessageKey({ providerMessageId: "3EB0C", authorJid: null, isGroup: true }, group, null),
    ).toBeNull();
  });

  it("omits the participant in a DM, where two parties make the key unambiguous", () => {
    const key = toWaMessageKey(
      { providerMessageId: "3EB0D", authorJid: null, isGroup: false },
      dm,
      self,
    );
    expect(key).toEqual({ remoteJid: dm, id: "3EB0D" });
    expect(key).not.toHaveProperty("participant");
  });

  it("still builds a DM key with no connected identity, because it needs none", () => {
    expect(
      toWaMessageKey({ providerMessageId: "3EB0E", authorJid: null, isGroup: false }, dm, null),
    ).not.toBeNull();
  });
});
