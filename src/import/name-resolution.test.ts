import { describe, expect, it } from "vitest";
import { NameResolver } from "./name-resolution.js";

describe("NameResolver", () => {
  it("resolves a name matching exactly one contact phone number", () => {
    const resolver = new NameResolver(
      [{ name: "Alice Example", phones: ["98765 43210"] }],
      {},
      "IN",
    );
    const outcome = resolver.resolve("Alice Example");
    expect(outcome).toMatchObject({ ok: true, resolved: { via: "contacts" } });
  });

  it("is case/whitespace insensitive on the name", () => {
    const resolver = new NameResolver(
      [{ name: "  Alice   Example  ", phones: ["98765 43210"] }],
      {},
      "IN",
    );
    expect(resolver.resolve("alice example").ok).toBe(true);
  });

  it("refuses a contact with more than one distinct phone number", () => {
    const resolver = new NameResolver(
      [{ name: "Bob Sample", phones: ["98765 43210", "98765 00000"] }],
      {},
      "IN",
    );
    expect(resolver.resolve("Bob Sample")).toEqual({
      ok: false,
      reason: "ambiguous",
    });
  });

  it("does not treat the same number saved twice as ambiguous", () => {
    const resolver = new NameResolver(
      [{ name: "Bob Sample", phones: ["98765 43210", "+91 98765 43210"] }],
      {},
      "IN",
    );
    expect(resolver.resolve("Bob Sample").ok).toBe(true);
  });

  it("resolves a raw phone-number-shaped sender name directly", () => {
    const resolver = new NameResolver([], {}, "IN");
    const outcome = resolver.resolve("+91 91234 56789");
    expect(outcome).toMatchObject({
      ok: true,
      resolved: { via: "raw-number" },
    });
  });

  it("prefers an explicit override over Contacts and raw-number parsing", () => {
    const resolver = new NameResolver(
      [{ name: "Alice Example", phones: ["98765 43210", "98765 00000"] }],
      { "Alice Example": "+919999999999" },
      "IN",
    );
    const outcome = resolver.resolve("Alice Example");
    expect(outcome).toEqual({
      ok: true,
      resolved: { e164: "+919999999999", via: "override" },
    });
  });

  it("reports not_found for an unknown, non-numeric name", () => {
    const resolver = new NameResolver([], {}, "IN");
    expect(resolver.resolve("Someone Unknown")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });
});
