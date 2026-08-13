import { describe, expect, it } from "vitest";
import { looksSecretBearing } from "./extract.js";

/**
 * Pins the *direction* of the guard, not a claim of completeness — see
 * `extract.ts`'s doc comment. Over-skipping costs one forgotten preference;
 * under-skipping writes a credential into `memories` in plaintext, where
 * recall can later surface it into a room.
 */
/**
 * These fixtures deliberately carry **no credential-shaped values**, only the
 * indicator words.
 *
 * That is not scanner appeasement at the cost of coverage: `SECRET_INDICATORS`
 * matches the *word* ("password", "api key", "access token", `-----BEGIN`) and
 * never looks at whatever follows it, so a value adds nothing to any assertion
 * here. Earlier versions read "the wifi password is hunter2" and "the API key:
 * sk-abc123", which a secret scanner flagged on the PR — a false positive that
 * cost real triage time and would have recurred on every scan, in exchange for
 * decoration the regex cannot see.
 *
 * Keep it that way when adding a case: exercise the indicator, never paste
 * anything shaped like a key.
 */
describe("looksSecretBearing", () => {
  it.each([
    "the wifi password is on the whiteboard",
    "I'll DM you the API key",
    "sharing our access token below",
    "the OTP just arrived on my phone",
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
    expect(looksSecretBearing("PASSWORD, capitalised, in a sentence")).toBe(
      true,
    );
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
