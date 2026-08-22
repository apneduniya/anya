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
runWhatsAppTransportContract("mock", () => createMockTransport(testSeed()), {
  // A fabricated key is correct here specifically: the mock has no real
  // WhatsApp on the other end to validate it against, so this genuinely
  // proves what needs proving — that a `send()` call carrying `replyTo` does
  // not throw, which is the exact assertion missing when two fatal bugs
  // shipped past a green suite (see plan 0007 §8, and transport.contract.ts's
  // own doc comment on this test).
  quoteTarget: {
    remoteJid: groupJid,
    id: "contract-test-quote-id",
    fromMe: false,
    participant: priyaJid,
    text: "the message being quoted",
  },
});

describe("createMockTransport (mock-specific driver surface)", () => {
  it("delivers receiveMessage to every onMessage subscriber, with sender name resolved from the seed", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{ senderName: string | null; text: string | null }> = [];
    transport.onMessage((m) => received.push({ senderName: m.senderName, text: m.text }));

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
      // An unquoted send records `null`, not an absent field — the shape is
      // uniform so a caller reading it never has to distinguish the two.
      { chatId: groupJid, text: "hi there", replyToId: null },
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

  it("defaults mentionedJids to an empty array and repliedTo to a callable accessor", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{
      mentionedJids: readonly string[];
      repliedTo: unknown;
    }> = [];
    transport.onMessage((m) =>
      received.push({ mentionedJids: m.mentionedJids, repliedTo: m.repliedTo }),
    );

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "plain text",
    });

    expect(received[0]?.mentionedJids).toEqual([]);
    expect(typeof received[0]?.repliedTo).toBe("function");
  });

  it("carries mentionedJids through when given", async () => {
    const transport = createMockTransport(testSeed());
    const received: (readonly string[])[] = [];
    transport.onMessage((m) => received.push(m.mentionedJids));

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "@anya thanks",
      mentionedJids: [toJid("anya@s.whatsapp.net")],
    });

    expect(received).toEqual([["anya@s.whatsapp.net"]]);
  });

  it("logs every send() in replyableMessages as isFromMe: true", async () => {
    const transport = createMockTransport(testSeed());
    await transport.start();
    await transport.send(groupJid, "3 tasks are open");

    expect(transport.replyableMessages).toEqual([
      {
        id: expect.any(String),
        chatId: groupJid,
        isFromMe: true,
        text: "3 tasks are open",
      },
    ]);
  });

  it("logs every receiveMessage() in replyableMessages as isFromMe: false", async () => {
    const transport = createMockTransport(testSeed());
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "hello",
    });

    expect(transport.replyableMessages).toEqual([
      {
        id: expect.any(String),
        chatId: groupJid,
        isFromMe: false,
        text: "hello",
      },
    ]);
  });

  it("resolves repliedTo to Anya's own prior message via replyTo: { kind: 'anya', index }", async () => {
    const transport = createMockTransport(testSeed());
    await transport.start();
    await transport.send(groupJid, "3 tasks are open: venue, speakers, swag.");

    const received: Array<{
      isFromMe: boolean;
      text: string | null;
    } | null> = [];
    transport.onMessage((m) => {
      m.repliedTo?.().then((r) => received.push(r));
    });

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "which one is closest to done?",
      replyTo: { kind: "anya", index: 0 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([
      {
        isFromMe: true,
        text: "3 tasks are open: venue, speakers, swag.",
        quoteKey: { remoteJid: groupJid, id: expect.any(String), participant: null },
      },
    ]);
  });

  it("resolves repliedTo to a prior human message via replyTo: { kind: 'human', index }", async () => {
    const transport = createMockTransport(testSeed());
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "Rahul, that's still wrong",
    });

    const received: Array<{ isFromMe: boolean; text: string | null } | null> = [];
    transport.onMessage((m) => {
      m.repliedTo?.().then((r) => received.push(r));
    });

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "actually never mind",
      replyTo: { kind: "human", index: 0 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([
      {
        isFromMe: false,
        text: "Rahul, that's still wrong",
        quoteKey: { remoteJid: groupJid, id: expect.any(String), participant: null },
      },
    ]);
  });

  it("resolves repliedTo to null when no replyTo was given at all", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{ isFromMe: boolean; text: string | null } | null> = [];
    transport.onMessage((m) => {
      m.repliedTo?.().then((r) => received.push(r));
    });

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "just chatting",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([null]);
  });

  it("resolves repliedTo to null for an out-of-range index — a REPL typo, not a crash", async () => {
    const transport = createMockTransport(testSeed());
    const received: Array<{ isFromMe: boolean; text: string | null } | null> = [];
    transport.onMessage((m) => {
      m.repliedTo?.().then((r) => received.push(r));
    });

    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "replying to nothing that exists",
      replyTo: { kind: "anya", index: 5 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([null]);
  });

  it("numbers replyableMessages independently per chat", async () => {
    const otherGroupJid = toJid("999900000002@g.us");
    const transport = createMockTransport({
      contacts: testSeed().contacts,
      groups: [...testSeed().groups, { jid: otherGroupJid, name: "Other Group", participants: [] }],
    });
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: groupJid,
      text: "in the first group",
    });
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: otherGroupJid,
      text: "in the other group",
    });

    const received: Array<{ isFromMe: boolean; text: string | null } | null> = [];
    transport.onMessage((m) => {
      m.repliedTo?.().then((r) => received.push(r));
    });

    // index 0 in otherGroupJid must resolve to the message actually sent
    // there, not the first message in `groupJid` sent earlier overall.
    transport.receiveMessage({
      senderJid: priyaJid,
      chatId: otherGroupJid,
      text: "replying within the other group",
      replyTo: { kind: "human", index: 0 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([
      {
        isFromMe: false,
        text: "in the other group",
        quoteKey: { remoteJid: otherGroupJid, id: expect.any(String), participant: null },
      },
    ]);
  });
});
