import { describe, expect, it } from "vitest";
import { looksSecretBearing } from "./extract.js";

/**
 * Pins the *direction* of the guard, not a claim of completeness — see
 * `extract.ts`'s doc comment. Over-skipping costs one forgotten preference;
 * under-skipping writes a credential into `memories` in plaintext, where
 * recall can later surface it into a room.
 */
describe("looksSecretBearing", () => {
  it.each([
    "the wifi password is hunter2",
    "here's the API key: sk-abc123",
    "sharing our access token below",
    "OTP is 448120",
    "my LinkedIn passcode for the page",
    "-----BEGIN RSA PRIVATE KEY-----",
    "one-time code just came through",
  ])("skips %j", (text) => {
    expect(looksSecretBearing(text)).toBe(true);
  });

  it.each([
    "I prefer written updates over calls",
    "I'll handle the venue booking",
    "the keynote is at 4pm",
    "I can help with the design work",
  ])("does not skip ordinary message %j", (text) => {
    expect(looksSecretBearing(text)).toBe(false);
  });

  it("matches case-insensitively", () => {
    expect(looksSecretBearing("PASSWORD: letmein")).toBe(true);
  });

  it("does not fire on a substring inside a longer word", () => {
    // "passwordless" and "tokenomics" are ordinary conversation in a tech
    // chapter; a substring match would silently stop extracting from any
    // message mentioning them.
    expect(looksSecretBearing("we should go passwordless for the portal")).toBe(
      false,
    );
    expect(looksSecretBearing("the tokenomics talk was great")).toBe(false);
  });
});
