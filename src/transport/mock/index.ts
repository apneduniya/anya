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
  InboundDelete,
  InboundMessage,
  Jid,
  RepliedToAccessor,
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
  /** Raw @-tagged JIDs for this mock message — the mock's own convention,
   * not a reproduction of WhatsApp's real @mention wire format. Distinct
   * from `isMentioned` (specifically "was Anya tagged"); mirrors
   * `InboundMessage.mentionedJids`. */
  readonly mentionedJids?: readonly Jid[];
  /**
   * References a prior entry in `replyableMessages`, addressed by direction
   * + a same-direction, same-chat index — `kind: "anya"` and `kind:
   * "human"` are numbered independently, matching the REPL's `:reply a<N>` /
   * `:reply <N>` syntax (`scripts/mock-whatsapp.ts`). Resolves to `null` at
   * `repliedTo()` call time if the referenced index doesn't exist — a REPL
   * typo, not a crash.
   */
  readonly replyTo?: {
    readonly kind: "anya" | "human";
    readonly index: number;
  };
}

/** One prior `receiveMessage` call, kept only so `:delete <N>` (the REPL's
 * own reference scheme, since a human operator can't reasonably type a raw
 * generated UUID) can name it by a short recent index instead of an id. */
export interface ReceivedMessageRecord {
  readonly id: string;
  readonly chatId: Jid;
  readonly senderJid: Jid;
}

/**
 * One prior message in either direction, kept so `receiveMessage`'s
 * `replyTo` input (and the REPL's `:reply`/`:reply a` commands) can name a
 * quotable message by a short recent index rather than a raw id — parallel
 * to but distinct from `ReceivedMessageRecord`/`receivedMessages` (which
 * only ever covers the human→Anya direction, for `:delete <N>`): the core
 * reply scenario this exists for requires referencing one of *Anya's own*
 * sent messages, which nothing else here indexes.
 */
export interface ReplyableMessageRecord {
  readonly id: string;
  readonly chatId: Jid;
  readonly isFromMe: boolean;
  readonly text: string;
}

function findReplyTarget(
  records: readonly ReplyableMessageRecord[],
  chatId: Jid,
  isFromMe: boolean,
  index: number,
): ReplyableMessageRecord | undefined {
  return records.filter((record) => record.chatId === chatId && record.isFromMe === isFromMe)[
    index
  ];
}

export interface MockTransport extends WhatsAppTransport {
  /** Simulates an inbound message from a mock contact — the REPL's hook
   * into the real pipeline. */
  receiveMessage(input: ReceiveMessageInput): void;
  /**
   * Simulates the sender of the message at `receivedMessages[index]`
   * deleting it for everyone (plan 0006 D8). Returns `false` (and does
   * nothing) for an out-of-range index rather than throwing — a REPL typo
   * is an ordinary mistake, not a crash.
   */
  receiveDelete(index: number): boolean;
  /** Every message `receiveMessage` has produced this session, oldest first
   * — the REPL prints `[msg #N]` after each one so an operator has
   * something to reference. */
  readonly receivedMessages: readonly ReceivedMessageRecord[];
  /** Every text message sent in either direction this session, oldest
   * first — see `ReplyableMessageRecord`'s own doc comment. */
  readonly replyableMessages: readonly ReplyableMessageRecord[];
  readonly contacts: readonly MockContact[];
  readonly groups: readonly MockGroup[];
  readonly sentMessages: readonly {
    chatId: Jid;
    text: string;
    /** The message this send quoted, or `null`. Recorded so a test can assert
     * that a quote was *requested*, which is the only half a mock can honestly
     * verify — whether WhatsApp renders it is not this adapter's to claim. */
    /** The id of the message this send quoted, or `null`. Recorded so a
     * test can assert a quote was *requested* — the only half a mock can
     * honestly verify; whether a real transport renders it correctly is not
     * this adapter's to claim. */
    replyToId: string | null;
  }[];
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
  readReceipts: true,
  // Honoured: `send` records what was quoted. Reactions are still false — the
  // mock has no reaction surface yet.
  replyQuotes: true,
  reactions: false,
  typingIndicator: true,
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
  const deleteHandlers = new Set<(event: InboundDelete) => void>();
  const stateHandlers = new Set<(state: ConnectionState) => void>();
  const receivedMessages: ReceivedMessageRecord[] = [];
  const replyableMessages: ReplyableMessageRecord[] = [];
  const sent: { chatId: Jid; text: string; replyToId: string | null }[] = [];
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

    onDelete(handler) {
      deleteHandlers.add(handler);
      return () => deleteHandlers.delete(handler);
    },

    async send(chatId: Jid, text: string, options?: SendOptions): Promise<SendResult> {
      if (state.status !== "connected") {
        throw new VendorError({
          vendor: "mock",
          failure: "unavailable",
          message: `cannot send while transport is ${state.status}`,
          context: { chatId, status: state.status },
        });
      }
      sent.push({
        chatId,
        text,
        replyToId: options?.replyTo?.id ?? null,
      });
      const providerMessageId = randomUUID();
      replyableMessages.push({
        id: providerMessageId,
        chatId,
        isFromMe: true,
        text,
      });
      process.stdout.write(`\n[Anya → ${chatNameFor(seed, chatId)}]: ${text}\n> `);
      return { providerMessageId };
    },

    async deleteMessage(chatId: Jid, providerMessageId: string) {
      process.stdout.write(`\n[Anya deleted a message for everyone in ${chatId}]\n`);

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

    async markRead(message: InboundMessage): Promise<void> {
      if (message.readReceiptKey === null) return;
      process.stdout.write(
        `\n[Anya marked message read in ${chatNameFor(seed, message.chatId)}]\n> `,
      );
    },

    async setTyping(chatId: Jid, presence: "composing" | "recording" | "paused"): Promise<void> {
      const label =
        presence === "composing"
          ? "is typing…"
          : presence === "recording"
            ? "is recording…"
            : "stopped typing";
      process.stdout.write(`\n[Anya ${label} in ${chatNameFor(seed, chatId)}]\n> `);
    },

    receiveMessage(input: ReceiveMessageInput) {
      const messageId = randomUUID();
      const replyTo = input.replyTo;
      const repliedTo: RepliedToAccessor = async () => {
        if (replyTo === undefined) return null;
        const target = findReplyTarget(
          replyableMessages,
          input.chatId,
          replyTo.kind === "anya",
          replyTo.index,
        );
        if (target === undefined) return null;
        return {
          isFromMe: target.isFromMe,
          text: target.text.length > 0 ? target.text : null,
          // Real, addressable — `target.id` is the same id `send()`/
          // `receiveMessage()` handed to `recordOutboundMessage`/
          // `recordInboundMessage` for this exact message, so
          // `resolveGenuineReplyAuthorship`'s correlation against
          // `messages.quoteKey` succeeds here exactly like it would against
          // a real zaileys-resolved quote (plan 0007 scenario 19) — the mock
          // has no wire to forge from, but the correlation path itself stays
          // exercisable end to end via `pnpm mock:whatsapp`.
          quoteKey: { remoteJid: target.chatId, id: target.id, participant: null },
        };
      };
      const message: InboundMessage = {
        id: messageId,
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
        mentionedJids: input.mentionedJids ?? [],
        repliedTo,
        sentAt: new Date(),
        // Synthetic, but shaped like a real one — so `markRead` (and the
        // REPL's own printed confirmation of it) is actually exercisable by
        // hand here, the same "real end-to-end path, only the socket is
        // mocked" posture this whole adapter already has.
        readReceiptKey: {
          remoteJid: input.chatId,
          id: messageId,
          participant: seed.groups.some((g) => g.jid === input.chatId) ? input.senderJid : null,
        },
        raw: { mock: true },
      };
      receivedMessages.push({
        id: messageId,
        chatId: message.chatId,
        senderJid: message.senderJid,
      });
      replyableMessages.push({
        id: messageId,
        chatId: message.chatId,
        isFromMe: false,
        text: input.text,
      });
      process.stdout.write(`[msg #${receivedMessages.length - 1}]\n`);
      for (const handler of messageHandlers) handler(message);
    },

    receiveDelete(index: number): boolean {
      const record = receivedMessages[index];
      if (record === undefined) return false;
      const event: InboundDelete = {
        chatId: record.chatId,
        providerMessageId: record.id,
        deletedByJid: record.senderJid,
        deletedAt: new Date(),
      };
      for (const handler of deleteHandlers) handler(event);
      return true;
    },

    async getGroupParticipants(groupJid: Jid): Promise<readonly GroupParticipant[]> {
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

    get receivedMessages() {
      return receivedMessages;
    },

    get replyableMessages() {
      return replyableMessages;
    },
  };
}
