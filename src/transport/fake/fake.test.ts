import { describe, expect, it } from "vitest";
import { toJid } from "../jid.js";
import { runWhatsAppTransportContract } from "../transport.contract.js";
import { createFakeTransport } from "./index.js";

// The suite every WhatsAppTransport adapter must pass unmodified — this is
// what actually runs in `pnpm test` (the zaileys equivalent needs a live
// session and only runs under `pnpm test:live`).
runWhatsAppTransportContract("fake", () => createFakeTransport());

describe("createFakeTransport (fake-specific driver surface)", () => {
  it("delivers emitMessage to every current onMessage subscriber", async () => {
    const transport = createFakeTransport();
    const received: string[] = [];
    transport.onMessage((m) => received.push(m.id ?? "null"));

    const message = {
      id: "abc123",
      chatId: toJid("120363000000000000@g.us"),
      senderJid: toJid("919876543210@s.whatsapp.net"),
      senderName: "Priya",
      isGroup: true,
      kind: "text" as const,
      text: "hello",
      image: null,
      voiceNote: null,
      attachment: null,
      isMentioned: false,
      isCommand: false,
      mentionedJids: [],
      repliedTo: null,
      readReceiptKey: null,
      sentAt: new Date(),
      raw: {},
    };
    transport.emitMessage(message);

    expect(received).toEqual(["abc123"]);
  });

  it("records every successful send in sentMessages", async () => {
    const transport = createFakeTransport();
    await transport.start();
    await transport.send(toJid("919999999999@s.whatsapp.net"), "hi");
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("hi");
  });

  it("does not record a rejected send attempt", async () => {
    const transport = createFakeTransport();
    await expect(
      transport.send(toJid("919999999999@s.whatsapp.net"), "hi"),
    ).rejects.toThrow();
    expect(transport.sentMessages).toHaveLength(0);
  });

  it("delivers emitDelete to every current onDelete subscriber", () => {
    const transport = createFakeTransport();
    const received: string[] = [];
    transport.onDelete((event) => received.push(event.providerMessageId));

    transport.emitDelete({
      chatId: toJid("120363000000000000@g.us"),
      providerMessageId: "abc123",
      deletedByJid: toJid("919876543210@s.whatsapp.net"),
      deletedAt: new Date(),
    });

    expect(received).toEqual(["abc123"]);
  });

  it("stops delivering to an unsubscribed onDelete handler", () => {
    const transport = createFakeTransport();
    let calls = 0;
    const unsubscribe = transport.onDelete(() => {
      calls++;
    });
    unsubscribe();

    transport.emitDelete({
      chatId: toJid("120363000000000000@g.us"),
      providerMessageId: "abc123",
      deletedByJid: toJid("919876543210@s.whatsapp.net"),
      deletedAt: new Date(),
    });

    expect(calls).toBe(0);
  });

  it("emitStateChange forces a transition without start()/stop()", () => {
    const transport = createFakeTransport();
    const statuses: string[] = [];
    transport.onStateChange((s) => statuses.push(s.status));
    transport.emitStateChange({ status: "reconnecting", attempt: 2 });
    expect(statuses).toEqual(["reconnecting"]);
  });

  it("accepts a capabilities override for testing a degraded adapter", () => {
    const transport = createFakeTransport({ groupAdminFlags: false });
    expect(transport.capabilities.groupAdminFlags).toBe(false);
    expect(transport.capabilities.pollDecoding).toBe(true); // untouched defaults survive
  });
});
