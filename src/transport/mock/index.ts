/**
 * An interactive `WhatsAppTransport` for local end-to-end testing
 * (`scripts/mock-whatsapp.ts`) — driven by a human via a terminal REPL
 * rather than by test code (`transport/fake/` is the test-code-driven
 * sibling). Everything downstream of this adapter — `identity/`'s trigger
 * gate and capability resolution, `agent/`'s session construction and real
 * Claude/Notion calls — runs for real; only the WhatsApp socket itself is
 * mocked, so a real end-to-end conversation can be exercised with no phone,
 * no WhatsApp account, and no `zaileys` session at all.
 *
 * `send()` writes directly to stdout (`process.stdout.write`, matching
 * `scripts/inspect-mcp-tools.ts`'s convention — `no-console` blocks
 * `console.*`, not this) so a reply prints the moment it's ready, without
 * the REPL needing to poll anything: `handleIncomingMessage` sends
 * fire-and-forget, and a real Claude/Notion round-trip can take a few
 * seconds, so the reply has to appear on its own schedule, interleaved with
 * whatever the human is typing next.
 */
import { randomUUID } from "node:crypto";
import { VendorError } from "../../lib/errors.js";
import type {
  AttachmentKind,
  ConnectionState,
  GroupParticipant,
  InboundMessage,
  Jid,
  SendAttachmentOptions,
  SendOptions,
  SendResult,
  TransportCapabilities,
  WhatsAppTransport,
} from "../types.js";

export interface MockContact {
  readonly jid: Jid;
  readonly pushName: string;
}

export interface MockGroup {
  readonly jid: Jid;
  readonly name: string;
  readonly participants: readonly GroupParticipant[];
}

export interface MockTransportSeed {
  readonly contacts: readonly MockContact[];
  readonly groups: readonly MockGroup[];
}

export interface ReceiveMessageInput {
  readonly senderJid: Jid;
  /** A group's JID, or the sender's own JID for a DM — matches how a real
   * WhatsApp chatId works (`transport/zaileys/schema.ts`'s header note on
   * `roomId`). */
  readonly chatId: Jid;
  readonly text: string;
  /** This mock's own convention for representing "@anya was mentioned" —
   * NOT a reproduction of WhatsApp's real @mention wire format (unverified,
   * out of scope to reproduce exactly). The REPL sets this explicitly
   * rather than trying to parse it out of free text. */
  readonly isMentioned?: boolean;
  readonly isCommand?: boolean;
}

export interface MockTransport extends WhatsAppTransport {
  /** Simulates an inbound message from a mock contact — the REPL's hook
   * into the real pipeline. */
  receiveMessage(input: ReceiveMessageInput): void;
  readonly contacts: readonly MockContact[];
  readonly groups: readonly MockGroup[];
  readonly sentMessages: readonly { chatId: Jid; text: string }[];
  readonly sentStickers: readonly { chatId: Jid; source: Buffer }[];
  readonly sentAttachments: readonly {
    chatId: Jid;
    kind: AttachmentKind;
    body: Buffer;
    mimeType: string;
  }[];
}

const MOCK_CAPABILITIES: TransportCapabilities = {
  pollDecoding: true,
  buttons: true,
  pairingCodeAuth: false,
  fetchHistory: false,
  groupAdminFlags: true,
  stickers: true,
  attachments: true,
  deleteForEveryone: true,
};

function displayNameFor(seed: MockTransportSeed, jid: Jid): string {
  return seed.contacts.find((c) => c.jid === jid)?.pushName ?? jid;
}

function chatNameFor(seed: MockTransportSeed, chatId: Jid): string {
  const group = seed.groups.find((g) => g.jid === chatId);
  if (group) return group.name;
  return displayNameFor(seed, chatId);
}

export function createMockTransport(seed: MockTransportSeed): MockTransport {
  const messageHandlers = new Set<(message: InboundMessage) => void>();
  const stateHandlers = new Set<(state: ConnectionState) => void>();
  const sent: { chatId: Jid; text: string }[] = [];
  const sentStickers: { chatId: Jid; source: Buffer }[] = [];
  const deletedMessages: { chatId: Jid; providerMessageId: string }[] = [];
  const sentAttachments: {
    chatId: Jid;
    kind: AttachmentKind;
    body: Buffer;
    mimeType: string;
  }[] = [];
  let state: ConnectionState = { status: "disconnected" };

  function setState(next: ConnectionState): void {
    state = next;
    for (const handler of stateHandlers) handler(next);
  }

  return {
    capabilities: MOCK_CAPABILITIES,
    contacts: seed.contacts,
    groups: seed.groups,

    async start() {
      setState({ status: "connecting" });
      setState({ status: "connected", since: new Date() });
    },

    async stop() {
      setState({ status: "disconnected" });
    },

    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },

    onStateChange(handler) {
      stateHandlers.add(handler);
      return () => stateHandlers.delete(handler);
    },

    async send(
      chatId: Jid,
      text: string,
      _options?: SendOptions,
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "mock",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sent.push({ chatId, text });
      process.stdout.write(
        `\n[Anya → ${chatNameFor(seed, chatId)}]: ${text}\n> `,
      );
      return { providerMessageId: randomUUID() };
    },

    async deleteMessage(chatId: Jid, providerMessageId: string) {
      process.stdout.write(
        `\n[Anya deleted a message for everyone in ${chatId}]\n`,
      );

      deletedMessages.push({ chatId, providerMessageId });

      return true;
    },

    async sendSticker(
      chatId: Jid,
      source: Buffer,
      _options?: { readonly animated?: boolean },
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "mock",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sentStickers.push({ chatId, source });
      // A terminal can't render a sticker image — this is the honest,
      // information-equivalent stand-in: confirms one was sent, without
      // claiming to show it.
      process.stdout.write(
        `\n[Anya → ${chatNameFor(seed, chatId)}]: (sent a sticker, ${source.byteLength} bytes)\n> `,
      );
      return { providerMessageId: randomUUID() };
    },

    async sendAttachment(
      chatId: Jid,
      kind: AttachmentKind,
      body: Buffer,
      mimeType: string,
      _options?: SendAttachmentOptions,
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "mock",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sentAttachments.push({ chatId, kind, body, mimeType });
      process.stdout.write(
        `\n[Anya → ${chatNameFor(seed, chatId)}]: (sent a ${kind}, ${mimeType}, ${body.byteLength} bytes)\n> `,
      );
      return { providerMessageId: randomUUID() };
    },

    receiveMessage(input: ReceiveMessageInput) {
      const message: InboundMessage = {
        id: randomUUID(),
        chatId: input.chatId,
        senderJid: input.senderJid,
        senderName: displayNameFor(seed, input.senderJid),
        isGroup: seed.groups.some((g) => g.jid === input.chatId),
        kind: "text",
        text: input.text,
        image: null,
        // Voice-note transcription (plan 0005 Phase 8) has no mock REPL path
        // — simulating a real ogg/opus buffer from a typed terminal command
        // isn't worth building; that flow is covered instead by
        // `turn.live.test.ts`'s fake-transcriber-backed live test.
        voiceNote: null,
        attachment: null,
        isMentioned: input.isMentioned ?? false,
        isCommand: input.isCommand ?? false,
        sentAt: new Date(),
        raw: { mock: true },
      };
      for (const handler of messageHandlers) handler(message);
    },

    async getGroupParticipants(groupJid: Jid): Promise<
      readonly GroupParticipant[]
    > {
      return seed.groups.find((g) => g.jid === groupJid)?.participants ?? [];
    },

    get sentMessages() {
      return sent;
    },

    get sentStickers() {
      return sentStickers;
    },

    get sentAttachments() {
      return sentAttachments;
    },
  };
}
