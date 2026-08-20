import { describe, expect, it } from "vitest";
import { parseWhatsAppExport } from "./whatsapp-export-parser.js";

describe("parseWhatsAppExport", () => {
  it("parses the Android export layout (24h, no seconds)", () => {
    const sample = [
      "31/12/23, 23:59 - Alice Example: Happy new year!",
      "01/01/24, 09:05 - Bob Sample: Same to you",
    ].join("\n");

    const { messages, systemLineCount } = parseWhatsAppExport(sample, "DMY");

    expect(systemLineCount).toBe(0);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      senderName: "Alice Example",
      text: "Happy new year!",
    });
    expect(messages[0]?.sentAt.getFullYear()).toBe(2023);
    expect(messages[0]?.sentAt.getMonth()).toBe(11); // December
    expect(messages[1]?.sentAt.getFullYear()).toBe(2024);
  });

  it("parses the Android export layout with 12h AM/PM", () => {
    const sample = "5/3/24, 11:59 PM - Alice Example: Almost midnight";
    const { messages } = parseWhatsAppExport(sample, "DMY");
    expect(messages[0]?.sentAt.getHours()).toBe(23);
  });

  it("parses the iOS export layout (brackets, seconds, LRM marks)", () => {
    const sample = "‎[15/06/24, 6:30:00 PM] ‎Bob Sample: On my way";
    const { messages } = parseWhatsAppExport(sample, "DMY");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      senderName: "Bob Sample",
      text: "On my way",
    });
    expect(messages[0]?.sentAt.getHours()).toBe(18);
  });

  it("joins a multi-line message onto the previous line", () => {
    const sample = [
      "01/01/24, 09:00 - Alice Example: First line",
      "second line, no timestamp",
      "third line",
    ].join("\n");
    const { messages } = parseWhatsAppExport(sample, "DMY");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe(
      "First line\nsecond line, no timestamp\nthird line",
    );
  });

  it("treats a message whose own text contains a colon correctly", () => {
    const sample = "01/01/24, 09:00 - Alice Example: check this: http://x.com";
    const { messages } = parseWhatsAppExport(sample, "DMY");
    expect(messages[0]).toMatchObject({
      senderName: "Alice Example",
      text: "check this: http://x.com",
    });
  });

  it("counts a system/notification line without a sender split", () => {
    const sample = [
      "01/01/24, 09:00 - Messages and calls are end-to-end encrypted.",
      "01/01/24, 09:01 - Alice Example added Bob Sample",
    ].join("\n");
    const { messages, systemLineCount } = parseWhatsAppExport(sample, "DMY");
    expect(systemLineCount).toBe(2);
    expect(messages.every((m) => m.senderName === null)).toBe(true);
  });

  it("respects the MDY date order flag", () => {
    const sample = "03/04/24, 09:00 - Alice Example: hi";
    const dmy = parseWhatsAppExport(sample, "DMY").messages[0]?.sentAt;
    const mdy = parseWhatsAppExport(sample, "MDY").messages[0]?.sentAt;
    expect(dmy?.getMonth()).toBe(3); // 3/4 read as day 3, month 4 -> April
    expect(mdy?.getMonth()).toBe(2); // 3/4 read as month 3, day 4 -> March
  });

  it("ignores blank lines and returns an empty result for empty input", () => {
    expect(parseWhatsAppExport("", "DMY")).toEqual({
      messages: [],
      systemLineCount: 0,
    });
  });
});
