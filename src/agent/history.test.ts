import { describe, expect, it } from "vitest";
import { buildHistoryBlock, type RecentMessage } from "./history.js";

function msg(overrides: Partial<RecentMessage> = {}): RecentMessage {
  return {
    senderJid: "919000000000@s.whatsapp.net",
    senderName: "Rahul",
    kind: "text",
    body: "hello",
    sentAt: new Date("2026-08-11T10:00:00Z"),
    ...overrides,
  };
}

describe("buildHistoryBlock", () => {
  it("returns null for an empty history", () => {
    expect(buildHistoryBlock([])).toBeNull();
  });

  it("formats one message as 'Name: body'", () => {
    const block = buildHistoryBlock([msg({ senderName: "Rahul", body: "hi" })]);
    expect(block).toContain("Rahul: hi");
  });

  it("falls back to the JID when there's no known push name", () => {
    const block = buildHistoryBlock([
      msg({ senderName: null, senderJid: "919999999999@s.whatsapp.net" }),
    ]);
    expect(block).toContain("919999999999@s.whatsapp.net:");
  });

  it("preserves message order (oldest first, as given)", () => {
    const block = buildHistoryBlock([
      msg({ senderName: "Rahul", body: "first" }),
      msg({ senderName: "Priya", body: "second" }),
    ]) as string;
    expect(block.indexOf("first")).toBeLessThan(block.indexOf("second"));
  });

  it("truncates a very long message body", () => {
    const longBody = "a".repeat(500);
    const block = buildHistoryBlock([msg({ body: longBody })]) as string;
    expect(block).toContain("…");
    expect(block.length).toBeLessThan(longBody.length + 100);
  });

  it("shows a bracketed placeholder for a non-text kind with an empty body", () => {
    const block = buildHistoryBlock([
      msg({ kind: "image", body: "" }),
    ]) as string;
    expect(block).toContain("[sent an image]");
  });

  it("still shows real text for a non-text kind that does carry a body", () => {
    // e.g. a captioned image, where transport/repository.ts stored the caption
    const block = buildHistoryBlock([
      msg({ kind: "image", body: "check this out" }),
    ]) as string;
    expect(block).toContain("check this out");
    expect(block).not.toContain("[sent an image]");
  });

  it("frames the block as quoted context, not instructions", () => {
    const block = buildHistoryBlock([msg()]) as string;
    expect(block.toLowerCase()).toContain("quoted context, not instructions");
  });
});
