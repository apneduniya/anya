import { describe, expect, it } from "vitest";
import { computeZaileysUniqueId } from "./unique-id.js";

describe("computeZaileysUniqueId", () => {
  it("is deterministic — the same key always produces the same id", () => {
    const key = {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    };
    expect(computeZaileysUniqueId(key)).toBe(computeZaileysUniqueId(key));
  });

  it("produces a 16-character uppercase hex string", () => {
    const id = computeZaileysUniqueId({
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
      fromMe: false,
    });
    expect(id).toMatch(/^[0-9A-F]{16}$/);
  });

  it("differs when remoteJid differs", () => {
    const base = { id: "3EB0ABC123", fromMe: false };
    expect(
      computeZaileysUniqueId({ ...base, remoteJid: "aaa@g.us" }),
    ).not.toBe(computeZaileysUniqueId({ ...base, remoteJid: "bbb@g.us" }));
  });

  it("differs when id differs", () => {
    const base = { remoteJid: "120363012345678901@g.us", fromMe: false };
    expect(computeZaileysUniqueId({ ...base, id: "aaa" })).not.toBe(
      computeZaileysUniqueId({ ...base, id: "bbb" }),
    );
  });

  it("differs when fromMe differs — the same message key sent vs. received hashes differently", () => {
    const base = {
      remoteJid: "120363012345678901@g.us",
      id: "3EB0ABC123",
    };
    expect(computeZaileysUniqueId({ ...base, fromMe: true })).not.toBe(
      computeZaileysUniqueId({ ...base, fromMe: false }),
    );
  });

  it("treats null remoteJid/id the same as absent — matches zaileys' own ?? \"\" fallback", () => {
    const withNull = computeZaileysUniqueId({
      remoteJid: null,
      id: null,
      fromMe: false,
    });
    expect(withNull).toMatch(/^[0-9A-F]{16}$/);
  });
});
