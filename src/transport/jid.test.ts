import { describe, expect, it } from "vitest";
import { isJid, toJid } from "./jid.js";

describe("jid", () => {
  it("recognises the three WhatsApp JID suffix variants", () => {
    expect(isJid("919876543210@s.whatsapp.net")).toBe(true);
    expect(isJid("120363012345678901@g.us")).toBe(true);
    expect(isJid("87654321098765@lid")).toBe(true);
  });

  it("rejects a bare phone number with no suffix", () => {
    expect(isJid("919876543210")).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isJid("")).toBe(false);
  });

  it("normalises a valid JID and trims surrounding whitespace", () => {
    expect(toJid("  919876543210@s.whatsapp.net  ")).toBe(
      "919876543210@s.whatsapp.net",
    );
  });

  it("throws on a malformed JID rather than silently passing it through", () => {
    expect(() => toJid("not-a-jid")).toThrow(/not a recognised WhatsApp JID/);
  });

  it("throws on an empty string rather than treating it as a null-ish default", () => {
    expect(() => toJid("")).toThrow();
  });
});
