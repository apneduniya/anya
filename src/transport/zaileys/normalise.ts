/**
 * Pure mapping: zaileys' `MessageContext` (already zod-parsed by `schema.ts`) to
 * Anya's own `InboundMessage`. No I/O, no logging — every function here is
 * fixture-testable with a plain object, no live connection.
 */
import { toJid } from "../jid.js";
import type { InboundMessage, MessageKind } from "../types.js";
import type { ParsedMessageContext } from "./schema.js";

/**
 * Maps zaileys' `ChatType` onto Anya's own canonical `MessageKind`. Anything not
 * explicitly listed degrades to `"unsupported"` rather than throwing — this is
 * the concrete mechanism behind "normalisation never crashes on an
 * unrecognised vendor kind" (the contract-test suite asserts this generically).
 */
const KIND_MAP: Partial<Record<ParsedMessageContext["chatType"], MessageKind>> =
  {
    text: "text",
    image: "image",
    video: "video",
    audio: "audio",
    document: "document",
    sticker: "sticker",
    poll: "poll",
  };

export function toMessageKind(
  chatType: ParsedMessageContext["chatType"],
): MessageKind {
  return KIND_MAP[chatType] ?? "unsupported";
}

/**
 * Returns `null` when the context carries no resolvable `roomId` — this should
 * not happen in practice (see the header note in `schema.ts`), but a message
 * transport can't safely guess which chat an unattributable message belongs to,
 * so the honest behaviour is to decline to normalise it rather than fabricate a
 * chat id. The caller (`zaileys/index.ts`) logs and drops the message.
 *
 * Throws if `roomId` or `senderId` are JID-shaped strings that `toJid` rejects —
 * deliberately, since that would mean zaileys handed us something structurally
 * unlike a WhatsApp JID, which is a data-integrity bug worth failing loudly on.
 * The caller wraps this in a try/catch and converts any throw to a logged
 * `VendorError` (`schema_mismatch`) rather than crashing the event handler.
 */
export function toInboundMessage(
  ctx: ParsedMessageContext,
  raw: unknown,
): InboundMessage | null {
  if (ctx.roomId === null) return null;

  return {
    id: ctx.uniqueId,
    chatId: toJid(ctx.roomId),
    senderJid: toJid(ctx.senderId),
    senderName: ctx.senderName,
    isGroup: ctx.isGroup,
    kind: toMessageKind(ctx.chatType),
    text: ctx.text.length > 0 ? ctx.text : null,
    isMentioned: ctx.isTagMe,
    isCommand: ctx.isPrefix,
    sentAt: new Date(ctx.timestamp),
    raw,
  };
}
