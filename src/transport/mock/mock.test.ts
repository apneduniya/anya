import { describe, expect, it } from "vitest";
import { toJid } from "../jid.js";
import { runWhatsAppTransportContract } from "../transport.contract.js";
import { createMockTransport } from "./index.js";

const groupJid = toJid("999900000001@g.us");
const priyaJid = toJid("919999000010@s.whatsapp.net");

function testSeed() {
  return {
    contacts: [{ jid: priyaJid, pushName: "Priya" }],
    groups: [
      {
        jid: groupJid,
        name: "Test Group",
        participants: [{ jid: priyaJid, isAdmin: true }],
      },
    ],
  };
}

// The same shared suite every WhatsAppTransport adapter must pass — see
// transport.contract.ts's header note.
runWhatsAppTransportContract("mock", () => createMockTransport(testSeed()));

describe("createMockTransport (mock-specific driver surface)", () => {
  it("delivers receiveMessage to every onMessage subscriber, with sender name resolved from the seed", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{ senderName: string | null; text: string | null }> =
      [];
    transport.onMessage((m) =>
      received.push({ senderName: m.senderName, text: m.text }),
    );

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "@anya hello",
      isMentioned: true,
    });

    expect(received).toEqual([{ senderName: "Priya", text: "@anya hello" }]);
  });

  it("marks isGroup true only when the chatId matches a seeded group", async () => {
    const transport = createMockTransport(testSeed());
    const received: boolean[] = [];
    transport.onMessage((m) => received.push(m.isGroup));

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "in group",
    });
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: priyaJid,
      text: "a dm",
    });

    expect(received).toEqual([true, false]);
  });

  it("records sent messages and resolves getGroupParticipants from the seed", async () => {
    const transport = createMockTransport(testSeed());
    await transport.start();
    await transport.send(groupJid, "hi there");

    expect(transport.sentMessages).toEqual([
      { chatId: groupJid, text: "hi there" },
    ]);

    const participants = await transport.getGroupParticipants(groupJid);
    expect(participants).toEqual([{ jid: priyaJid, isAdmin: true }]);
  });

  it("defaults isMentioned/isCommand to false when not given", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{ isMentioned: boolean; isCommand: boolean }> = [];
    transport.onMessage((m) =>
      received.push({ isMentioned: m.isMentioned, isCommand: m.isCommand }),
    );

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "plain text",
    });

    expect(received).toEqual([{ isMentioned: false, isCommand: false }]);
  });
});
