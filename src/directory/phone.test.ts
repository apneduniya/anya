import { describe, expect, it } from "vitest";
import { normalisePhone } from "./phone.js";

describe("normalisePhone", () => {
  it("parses a bare 10-digit Indian number using the default country", () => {
    const result = normalisePhone("9876543210", "IN");
    expect(result?.e164).toBe("+919876543210");
    expect(result?.country).toBe("IN");
  });

  it("parses an already-international number, ignoring the default country", () => {
    const result = normalisePhone("+1 415 555 2671", "IN");
    expect(result?.country).toBe("US");
  });

  it("strips spaces, dashes, and parentheses", () => {
    const result = normalisePhone("+91-98765-43210", "IN");
    expect(result?.e164).toBe("+919876543210");
  });

  it("returns undefined for empty input, never throws", () => {
    expect(normalisePhone("", "IN")).toBeUndefined();
    expect(normalisePhone("   ", "IN")).toBeUndefined();
  });

  it("returns undefined for unparseable garbage, never throws", () => {
    expect(normalisePhone("N/A", "IN")).toBeUndefined();
    expect(normalisePhone("not a phone number", "IN")).toBeUndefined();
  });

  it("returns undefined for a too-short number rather than accepting it", () => {
    // /max metadata gives real digit-pattern validation, not just a length check —
    // this is exactly why /max was chosen over the default /min import.
    expect(normalisePhone("12345", "IN")).toBeUndefined();
  });

  it("throws a clear config error for an invalid default-country code, rather than misparsing", () => {
    expect(() => normalisePhone("9876543210", "XX")).toThrow(
      /not a recognised ISO country code/,
    );
  });
});
