/**
 * Pure mapping: zaileys' `MessageContext` (already zod-parsed by `schema.ts`) to
 * Anya's own `InboundMessage`. No I/O, no logging — every function here is
 * fixture-testable with a plain object, no live connection.
 */
import { toJid } from "../jid.js";
import type {
  InboundImage,
  InboundMessage,
  MessageKind,
  SupportedImageMimeType,
} from "../types.js";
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

const SUPPORTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

function isSupportedImageMimeType(
  value: string,
): value is SupportedImageMimeType {
  return SUPPORTED_IMAGE_MIME_TYPES.has(value);
}

/**
 * zaileys' real `MessageContext.media` (verified against
 * `node_modules/zaileys/dist/events/context.d.ts`) is a discriminated union
 * carrying methods (`buffer(): Promise<Buffer>`), which zod cannot validate
 * as data the way `schema.ts` validates the rest of the context — so this
 * reads directly off the raw, not-zod-parsed context object, with its own
 * runtime guard. Still "the adapter owns the parse"
 * (agents/conventions/vendor-adapters.md rule 2): the guard IS the parse,
 * just not a zod one, because the shape being parsed isn't plain data.
 */
function extractImageMedia(raw: unknown): {
  readonly mimetype: string | null;
  readonly buffer: () => Promise<Buffer>;
} | null {
  if (typeof raw !== "object" || raw === null) return null;
  const media = (raw as { media?: unknown }).media;
  if (typeof media !== "object" || media === null) return null;
  const candidate = media as {
    type?: unknown;
    mimetype?: unknown;
    buffer?: unknown;
  };
  if (candidate.type !== "image") return null;
  if (typeof candidate.buffer !== "function") return null;
  if (typeof candidate.mimetype !== "string" && candidate.mimetype !== null) {
    return null;
  }
  return {
    mimetype: candidate.mimetype,
    buffer: candidate.buffer.bind(media) as () => Promise<Buffer>,
  };
}

/**
 * `null` whenever the message isn't an image, or the vendor's media object
 * doesn't structurally match, or its mimetype doesn't map onto a
 * `SupportedImageMimeType` — every case degrades safely, never throws,
 * matching `toMessageKind`'s "unsupported degrades, never crashes"
 * convention (ADR 0011-adjacent: an unmapped mimetype reaching the SDK
 * would be a runtime failure, so it's dropped here instead).
 */
export function toInboundImage(
  chatType: ParsedMessageContext["chatType"],
  raw: unknown,
): InboundImage | null {
  if (chatType !== "image") return null;
  const media = extractImageMedia(raw);
  if (!media || media.mimetype === null) return null;
  if (!isSupportedImageMimeType(media.mimetype)) return null;
  return { mimeType: media.mimetype, download: media.buffer };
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
    image: toInboundImage(ctx.chatType, raw),
    isMentioned: ctx.isTagMe,
    isCommand: ctx.isPrefix,
    sentAt: new Date(ctx.timestamp),
    raw,
  };
}
