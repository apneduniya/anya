/**
 * `handleIncomingMessage`'s full sequencing (trigger gate → access
 * resolution → runTurn → reply dispatch), against a real Postgres (same
 * reasoning as the other `agent/*.live.test.ts` files) but the fake
 * transport (`transport/fake/`) and fake rocky-proxy session
 * (`agent/fake/`) — no real WhatsApp socket, no real `claude` CLI.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RockyEvent } from "@rocky-proxy/sdk";
import { loadConfig } from "../config/index.js";
import { connect, type DbHandle } from "../db/index.js";
import { contacts, organizations } from "../db/schema.js";
import { createLogger } from "../lib/logger.js";
import { createFakeTransport } from "../transport/fake/index.js";
import { toJid } from "../transport/jid.js";
import type { InboundMessage } from "../transport/types.js";
import { createFakeRockySession } from "./fake/index.js";
import {
  handleIncomingMessage,
  type MessageHandlerDeps,
} from "./handle-message.js";

const config = loadConfig();
let handle: DbHandle;
let organizationId: string;

const groupJid = toJid("120363000000000000@g.us");
const outsideGroupJid = toJid("120363999999999999@g.us");
const senderJid = toJid("919876500051@s.whatsapp.net");
const log = createLogger({ level: "silent", pretty: false });

function baseDeps(
  transport: ReturnType<typeof createFakeTransport>,
  sessionFactory: MessageHandlerDeps["sessionFactory"],
  overrides: Partial<MessageHandlerDeps> = {},
): MessageHandlerDeps {
  return {
    db: handle.db,
    clock: () => new Date(),
    log,
    sessionFactory,
    transport,
    sourceVendor: "fake",
    organization: {
      id: organizationId,
      slug: "x",
      name: "X",
      timezone: "UTC",
      creatorContacts: [],
    },
    configuredGroupJid: groupJid,
    configuredOrganiserDmJid: null,
    notion: { token: "" },
    mainModel: "claude-sonnet-5",
    confirmationClassifier: {
      apiKey: "unused",
      model: "claude-haiku-4-5-20251001",
    },
    dryRun: false,
    ...overrides,
  };
}

function groupMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "msg-1",
    chatId: groupJid,
    senderJid,
    senderName: "Test Sender",
    isGroup: true,
    kind: "text",
    text: "@anya hello",
    image: null,
    isMentioned: true,
    isCommand: false,
    sentAt: new Date(),
    raw: {},
    ...overrides,
  };
}

async function flush(): Promise<void> {
  // handleIncomingMessage is fire-and-forget (void async IIFE) — give its
  // microtasks a turn before asserting.
  await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeAll(async () => {
  handle = connect(config.databaseUrl);
  await handle.db
    .insert(contacts)
    .values({ jid: senderJid })
    .onConflictDoNothing({ target: contacts.jid });
  const [org] = await handle.db
    .insert(organizations)
    .values({
      slug: "handle-message-live-test",
      name: "Handle Message Live Test",
    })
    .returning();
  if (!org) throw new Error("expected an inserted organization");
  organizationId = org.id;
});

afterAll(async () => {
  await handle.db
    .delete(organizations)
    .where(eq(organizations.id, organizationId));
  await handle.close();
});

describe("handleIncomingMessage", () => {
  it("ignores a message from outside the configured group and the organiser DM — never touches the session factory", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({ events: [] });

    handleIncomingMessage(
      baseDeps(transport, factory),
      groupMessage({ chatId: outsideGroupJid }),
    );
    await flush();

    expect(transport.sentMessages).toEqual([]);
  });

  it("ignores an untriggered message in the configured group (no mention, no command)", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory } = createFakeRockySession({ events: [] });

    handleIncomingMessage(
      baseDeps(transport, factory),
      groupMessage({ isMentioned: false, isCommand: false }),
    );
    await flush();

    expect(transport.sentMessages).toEqual([]);
  });

  it("runs a full turn for a triggered message and sends the reply back through transport.send", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "Anya says hi." },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flush();

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya says hi.");
    expect(transport.sentMessages[0]?.chatId).toBe(groupJid);
  });

  it("dry run logs the would-be reply but never calls transport.send", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "would have said this" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(
      baseDeps(transport, factory, { dryRun: true }),
      groupMessage(),
    );
    await flush();

    expect(transport.sentMessages).toEqual([]);
  });

  it("discovery mode (no configured group JID) never reaches the session factory", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const { factory, recorder } = createFakeRockySession({ events: [] });

    handleIncomingMessage(
      baseDeps(transport, factory, { configuredGroupJid: null }),
      groupMessage(),
    );
    await flush();

    expect(recorder.providerIdsRequested).toEqual([]);
    expect(transport.sentMessages).toEqual([]);
  });

  it("a [[sticker:mood]] marker in the reply is stripped from the text and sent as a real sticker", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      {
        type: "text_delta",
        text: "Anya found three tasks. [[sticker:excited]]",
      },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flush();

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya found three tasks.");
    expect(transport.sentStickers).toHaveLength(1);
    expect(transport.sentStickers[0]?.chatId).toBe(groupJid);
    expect(transport.sentStickers[0]?.source.byteLength).toBeGreaterThan(0);
  });

  it("an invalid/hallucinated mood is stripped from the text but never sent as a sticker", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "hello [[sticker:not_a_real_mood]]" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(baseDeps(transport, factory), groupMessage());
    await flush();

    expect(transport.sentMessages[0]?.text).toBe("hello");
    expect(transport.sentStickers).toEqual([]);
  });

  it("dry run blocks a chosen sticker from being sent, same as it blocks the text reply", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "hi [[sticker:calm]]" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(
      baseDeps(transport, factory, { dryRun: true }),
      groupMessage(),
    );
    await flush();

    expect(transport.sentMessages).toEqual([]);
    expect(transport.sentStickers).toEqual([]);
  });

  it("an image-only message (text: null, image present) still reaches runTurn — the text===null gate checks image too", async () => {
    const transport = createFakeTransport();
    await transport.start();
    const events: RockyEvent[] = [
      { type: "text_delta", text: "Anya sees a picture!" },
      { type: "result", subtype: "success", isError: false },
    ];
    const { factory } = createFakeRockySession({ events });

    handleIncomingMessage(
      baseDeps(transport, factory),
      groupMessage({
        text: null,
        image: {
          mimeType: "image/png",
          download: async () => Buffer.from("fake-png-bytes"),
        },
      }),
    );
    await flush();

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.text).toBe("Anya sees a picture!");
  });
});
