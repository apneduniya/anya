import { describe, expect, it } from "vitest";
import { sanitiseRawPayload } from "./repository.js";

describe("sanitiseRawPayload", () => {
  it("strips text and body keys so message content is never duplicated", () => {
    const raw = {
      text: "hello group",
      isForwarded: false,
      deviceType: "android",
    };
    expect(sanitiseRawPayload(raw)).toEqual({
      isForwarded: false,
      deviceType: "android",
    });
  });

  it("strips body too, in case an adapter names the field differently", () => {
    const raw = { body: "hello", id: "abc123" };
    expect(sanitiseRawPayload(raw)).toEqual({ id: "abc123" });
  });

  it("preserves metadata that carries no message content", () => {
    const raw = {
      isGroup: true,
      timestamp: 123,
      mentions: ["a@s.whatsapp.net"],
    };
    expect(sanitiseRawPayload(raw)).toEqual(raw);
  });

  it("degrades to null for a non-object payload rather than throwing", () => {
    expect(sanitiseRawPayload("just a string")).toBeNull();
    expect(sanitiseRawPayload(42)).toBeNull();
    expect(sanitiseRawPayload(null)).toBeNull();
    expect(sanitiseRawPayload(undefined)).toBeNull();
  });

  it("degrades to null for an array rather than stripping keys off it", () => {
    expect(sanitiseRawPayload(["text", "not", "an", "object"])).toBeNull();
  });

  it("never lets the stripped keys reappear as `undefined` entries", () => {
    const result = sanitiseRawPayload({ text: "x", deviceType: "ios" });
    expect(result).not.toHaveProperty("text");
    expect(Object.keys(result ?? {})).toEqual(["deviceType"]);
  });
});
