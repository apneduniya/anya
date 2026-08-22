/**
 * An in-memory `WhatsAppTransport` for unit tests and for driving
 * `transport.contract.ts` without a network. See
 * agents/conventions/vendor-adapters.md rule 5: every port needs a fake adapter
 * so callers above it are testable without a live vendor.
 */
import { randomUUID } from "node:crypto";
import { VendorError } from "../../lib/errors.js";
import type {
  AttachmentKind,
  ConnectionState,
  GroupParticipant,
  InboundDelete,
  InboundMessage,
  InboundMessageKey,
  Jid,
  SendAttachmentOptions,
  SendOptions,
  SendResult,
  TransportCapabilities,
  WhatsAppTransport,
} from "../types.js";

export interface SentMessage {
  readonly chatId: Jid;
  readonly text: string;
  readonly options: SendOptions | undefined;
}

export interface SentSticker {
  readonly chatId: Jid;
  readonly source: Buffer;
  readonly options: { readonly animated?: boolean } | undefined;
}

export interface SentAttachment {
  readonly chatId: Jid;
  readonly kind: AttachmentKind;
  readonly body: Buffer;
  readonly mimeType: string;
  readonly options: SendAttachmentOptions | undefined;
}

export interface FakeTransport extends WhatsAppTransport {
  /** Delivers a message to every current `onMessage` subscriber. */
  emitMessage(message: InboundMessage): void;
  /** Delivers a delete event to every current `onDelete` subscriber (plan
   * 0006 D8). Mirrors `emitMessage` exactly — this is the test-only
   * injection point `runWhatsAppTransportContract` and unit tests use, since
   * there is no real vendor payload to construct one from here. */
  emitDelete(event: InboundDelete): void;
  /** Forces a connection-state transition without going through start()/stop(). */
  emitStateChange(state: ConnectionState): void;
  /** Sets what getGroupParticipants(groupJid) resolves to for a given group. */
  setGroupParticipants(groupJid: Jid, participants: readonly GroupParticipant[]): void;
  readonly sentMessages: readonly SentMessage[];
  readonly sentStickers: readonly SentSticker[];
  readonly sentAttachments: readonly SentAttachment[];
  /** Every `deleteMessage` call, so a test can assert Anya retracted the right
   * message rather than merely that she said something apologetic. */
  readonly deletedMessages: readonly DeletedMessage[];
  /** Makes the next `deleteMessage` resolve `false`, standing in for WhatsApp
   * refusing an unsend past its window — the branch where Anya has to say she
   * could not take it back. */
  failNextDelete(): void;
  /** Every `markRead` call whose message actually carried a `readReceiptKey` —
   * a call with `readReceiptKey: null` is a no-op and deliberately not
   * recorded here, matching the real adapter's own behaviour. */
  readonly markedRead: readonly InboundMessageKey[];
  /** Every `setTyping` call, in order — a test asserting "she showed typing
   * during the turn" checks this, not a mock of the underlying timer. */
  readonly typingSignals: readonly TypingSignal[];
}

export interface TypingSignal {
  readonly chatId: Jid;
  readonly presence: "composing" | "recording" | "paused";
}

export interface DeletedMessage {
  readonly chatId: Jid;
  readonly providerMessageId: string;
}

const DEFAULT_CAPABILITIES: TransportCapabilities = {
  pollDecoding: true,
  buttons: true,
  pairingCodeAuth: true,
  fetchHistory: true,
  groupAdminFlags: true,
  stickers: true,
  attachments: true,
  deleteForEveryone: true,
  readReceipts: true,
  // Both false until the adapter actually wires them. A capability flag
  // that overstates what the adapter does is worse than no flag: callers
  // are required to trust it (vendor-adapters.md rule 4), so a premature
  // `true` turns "check the flag" into a lie they cannot detect.
  replyQuotes: false,
  reactions: false,
  typingIndicator: true,
};

/**
 * `capabilitiesOverride` lets a test exercise a "degraded" adapter (e.g. one
 * lacking `groupAdminFlags`) without touching the real zaileys adapter — the
 * default matches zaileys' actual capabilities so the fake is a faithful
 * stand-in unless a test deliberately asks otherwise.
 */
export function createFakeTransport(
  capabilitiesOverride: Partial<TransportCapabilities> = {},
): FakeTransport {
  const capabilities: TransportCapabilities = {
    ...DEFAULT_CAPABILITIES,
    ...capabilitiesOverride,
  };
  const messageHandlers = new Set<(message: InboundMessage) => void>();
  const deleteHandlers = new Set<(event: InboundDelete) => void>();
  const stateHandlers = new Set<(state: ConnectionState) => void>();
  const sent: SentMessage[] = [];
  const sentStickers: SentSticker[] = [];
  const sentAttachments: SentAttachment[] = [];
  const deletedMessages: DeletedMessage[] = [];
  const markedRead: InboundMessageKey[] = [];
  const typingSignals: TypingSignal[] = [];
  let nextDeleteFails = false;
  const groupParticipants = new Map<Jid, readonly GroupParticipant[]>();
  let state: ConnectionState = { status: "disconnected" };

  function setState(next: ConnectionState): void {
    state = next;
    for (const handler of stateHandlers) handler(next);
  }

  return {
    capabilities,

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

    onDelete(handler) {
      deleteHandlers.add(handler);
      return () => deleteHandlers.delete(handler);
    },

    async send(chatId: Jid, text: string, options?: SendOptions): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "fake",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sent.push({ chatId, text, options });
      return { providerMessageId: randomUUID() };
    },

    async deleteMessage(chatId: Jid, providerMessageId: string) {
      if (nextDeleteFails) {
        nextDeleteFails = false;
        return false;
      }
      deletedMessages.push({ chatId, providerMessageId });
      return true;
    },

    async sendSticker(
      chatId: Jid,
      source: Buffer,
      options?: { readonly animated?: boolean },
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "fake",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sentStickers.push({ chatId, source, options });
      return { providerMessageId: randomUUID() };
    },

    async sendAttachment(
      chatId: Jid,
      kind: AttachmentKind,
      body: Buffer,
      mimeType: string,
      options?: SendAttachmentOptions,
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "fake",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sentAttachments.push({ chatId, kind, body, mimeType, options });
      return { providerMessageId: randomUUID() };
    },

    async markRead(message: InboundMessage): Promise<void> {
      if (message.readReceiptKey === null) return;
      markedRead.push(message.readReceiptKey);
    },

    async setTyping(chatId: Jid, presence: "composing" | "recording" | "paused"): Promise<void> {
      typingSignals.push({ chatId, presence });
    },

    emitMessage(message) {
      for (const handler of messageHandlers) handler(message);
    },

    emitDelete(event) {
      for (const handler of deleteHandlers) handler(event);
    },

    emitStateChange(next) {
      setState(next);
    },

    async getGroupParticipants(groupJid): Promise<readonly GroupParticipant[]> {
      return groupParticipants.get(groupJid) ?? [];
    },

    setGroupParticipants(groupJid, participants) {
      groupParticipants.set(groupJid, participants);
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

    get deletedMessages() {
      return deletedMessages;
    },

    failNextDelete() {
      nextDeleteFails = true;
    },

    get markedRead() {
      return markedRead;
    },

    get typingSignals() {
      return typingSignals;
    },
  };
}
