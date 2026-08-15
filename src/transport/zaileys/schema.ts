/**
 * The zod schema for zaileys' `MessageContext`, owned entirely by this adapter
 * (agents/conventions/vendor-adapters.md rule 2 — the adapter owns its parse).
 *
 * Deliberately validates only the fields `normalise.ts` actually reads, not the
 * full vendor shape (which also carries methods like `reply()`/`react()` that
 * zod has no business validating). Unknown keys are stripped by zod's default
 * behaviour, which is what we want — the full context still gets archived
 * verbatim as `raw` in `types.ts`'s `InboundMessage.raw`, independent of this
 * schema.
 *
 * One load-bearing correction discovered by reading zaileys' actual source
 * (`buildMessageContext` in `events/context.ts`), not just its type
 * declarations: `MessageContext.chatId` is **the raw WhatsApp message id**
 * (`key.id`), not a chat/conversation identifier — an easy, wrong-looking-right
 * assumption. The actual "which chat is this in" field is `roomId` (the group
 * JID for groups; the DM peer's JID otherwise). `normalise.ts` maps from
 * `roomId`, never `chatId`, and `uniqueId` (a hash of `remoteJid|id|fromMe`) —
 * not `chatId` — is what becomes our stable `providerMessageId`.
 */
import { z } from "zod";

/** Mirrors zaileys' `ChatType` union (`events/context.ts`). */
export const chatTypeSchema = z.enum([
  "text",
  "image",
  "video",
  "audio",
  "document",
  "sticker",
  "poll",
  "contact",
  "location",
  "live-location",
  "event",
  "album",
  "group-invite",
  "product",
  "order",
  "payment",
  "buttons",
  "list",
  "interactive",
  "template",
  "unknown",
]);

export const messageContextSchema = z.object({
  uniqueId: z.string().min(1),
  /** Nullable in the vendor type; in practice always populated when isGroup is
   * derivable, but this schema must not assume the vendor's implementation detail. */
  roomId: z.string().min(1).nullable(),
  senderId: z.string().min(1),
  senderName: z.string().nullable(),
  chatType: chatTypeSchema,
  text: z.string(),
  isFromMe: z.boolean(),
  isGroup: z.boolean(),
  isTagMe: z.boolean(),
  /** Computed by zaileys from `ClientOptions.commandPrefix` (`client.ts`). */
  isPrefix: z.boolean(),
  timestamp: z.number().int().positive(),
  /** Every @-tagged JID as a raw string (verified against `MessageContext
   * .mentions: string[]` in `dist/events/context.d.ts`) — `normalise.ts`'s
   * `toMentionedJids` maps each through `toJid`, dropping anything that
   * doesn't parse rather than throwing. */
  mentions: z.array(z.string()).default([]),
});

export type ParsedMessageContext = z.infer<typeof messageContextSchema>;

/**
 * What `MessageContext.replied()` resolves to, once actually called — parsed
 * lazily at call time by `normalise.ts`'s `extractRepliedToAccessor`, never at
 * message-arrival time (this codebase's own rule that an adapter validates
 * only what it reads, and `replied()` is read only by the one new trigger
 * rule that needs it). `text` mirrors `messageContextSchema`'s own field —
 * always a string on the wire, `""` for a non-text quoted message, normalised
 * to `null` the same way `toInboundMessage` already does for the outer
 * message's own `text`.
 */
export const repliedMessageContextSchema = z.object({
  isFromMe: z.boolean(),
  text: z.string(),
});

export type ParsedRepliedMessageContext = z.infer<
  typeof repliedMessageContextSchema
>;

/** Mirrors `ConnectionEventMap["disconnect"]` (`client/types.ts`). */
export const disconnectPayloadSchema = z.object({
  reason: z.string(),
  willReconnect: z.boolean(),
});

export type ParsedDisconnectPayload = z.infer<typeof disconnectPayloadSchema>;

/**
 * Mirrors Baileys' `IMessageKey` (verified against
 * `baileys/WAProto/index.d.ts`) — every field genuinely optional/nullable on
 * the wire. Validates only what `computeZaileysUniqueId`/`toInboundDelete`
 * read (rule 2), never the full vendor key shape.
 */
export const deleteKeySchema = z.object({
  remoteJid: z.string().nullable().optional(),
  id: z.string().nullable().optional(),
  fromMe: z.boolean().nullable().optional(),
});

/** Mirrors zaileys' `DeletePayload` (`events/types.d.ts`). */
export const deletePayloadSchema = z.object({
  key: deleteKeySchema,
  deletedFor: z.enum(["everyone", "me"]),
  sender: z.object({ jid: z.string().min(1) }),
  timestamp: z.number(),
});

export type ParsedDeletePayload = z.infer<typeof deletePayloadSchema>;
