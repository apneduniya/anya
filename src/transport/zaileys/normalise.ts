/**
 * Pure mapping: zaileys' `MessageContext` (already zod-parsed by `schema.ts`) to
 * Anya's own `InboundMessage`. No I/O, no logging — every function here is
 * fixture-testable with a plain object, no live connection.
 */
import { toJid, type Jid } from "../jid.js";
import type {
  AttachmentKind,
  InboundAttachment,
  InboundDelete,
  InboundImage,
  InboundMessage,
  InboundMessageKey,
  InboundVoiceNote,
  MessageKind,
  RepliedToAccessor,
  SupportedImageMimeType,
} from "../types.js";
import {
  messageWithKeySchema,
  repliedMessageContextSchema,
  type ParsedDeletePayload,
  type ParsedMessageContext,
} from "./schema.js";
import { computeZaileysUniqueId } from "./unique-id.js";

/**
 * Maps zaileys' `ChatType` onto Anya's own canonical `MessageKind`. Anything not
 * explicitly listed degrades to `"unsupported"` rather than throwing — this is
 * the concrete mechanism behind "normalisation never crashes on an
 * unrecognised vendor kind" (the contract-test suite asserts this generically).
 */
const KIND_MAP: Partial<Record<ParsedMessageContext["chatType"], MessageKind>> = {
  text: "text",
  image: "image",
  video: "video",
  audio: "audio",
  document: "document",
  sticker: "sticker",
  poll: "poll",
};

export function toMessageKind(chatType: ParsedMessageContext["chatType"]): MessageKind {
  return KIND_MAP[chatType] ?? "unsupported";
}

const SUPPORTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

function isSupportedImageMimeType(value: string): value is SupportedImageMimeType {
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
 * WhatsApp's own real, protocol-level mimetype for a push-to-talk recording
 * (verified via research 2026-08-14 against Baileys' actual send path —
 * `audio/ogg; codecs=opus`), used only as a fallback for the rare case
 * zaileys hands back a `null` mimetype for an otherwise-valid `ptt` message —
 * never a guess invented for this codebase, a documented protocol constant.
 */
const WHATSAPP_VOICE_NOTE_FALLBACK_MIME_TYPE = "audio/ogg; codecs=opus";

/**
 * Same "reads the raw, not-zod-parsed context" reasoning as `extractImageMedia`
 * — `ptt` and `fileSize` are real fields on zaileys' `MediaAttachment`
 * (verified against `node_modules/zaileys/dist/events/context.d.ts`), not
 * invented here.
 */
function extractVoiceNoteMedia(raw: unknown): {
  readonly mimetype: string | null;
  readonly fileSize: number | null;
  readonly buffer: () => Promise<Buffer>;
} | null {
  if (typeof raw !== "object" || raw === null) return null;
  const media = (raw as { media?: unknown }).media;
  if (typeof media !== "object" || media === null) return null;
  const candidate = media as {
    type?: unknown;
    mimetype?: unknown;
    fileSize?: unknown;
    ptt?: unknown;
    buffer?: unknown;
  };
  if (candidate.type !== "audio") return null;
  if (candidate.ptt !== true) return null;
  if (typeof candidate.buffer !== "function") return null;
  if (typeof candidate.mimetype !== "string" && candidate.mimetype !== null) {
    return null;
  }
  return {
    mimetype: candidate.mimetype,
    fileSize: typeof candidate.fileSize === "number" ? candidate.fileSize : null,
    buffer: candidate.buffer.bind(media) as () => Promise<Buffer>,
  };
}

/**
 * `null` whenever the message isn't a `ptt` audio message, or the vendor's
 * media object doesn't structurally match — degrades safely, never throws,
 * same convention as `toInboundImage`. Unlike images, there is no mimetype
 * allowlist: a `null` vendor mimetype falls back to WhatsApp's own known
 * protocol constant rather than being dropped, since every real WhatsApp
 * voice note genuinely is that format regardless of what zaileys reports.
 */
export function toInboundVoiceNote(
  chatType: ParsedMessageContext["chatType"],
  raw: unknown,
): InboundVoiceNote | null {
  if (chatType !== "audio") return null;
  const media = extractVoiceNoteMedia(raw);
  if (!media) return null;
  // `??`, not a plain truthiness check — but an *empty string* vendor
  // mimetype would still slip past `??` (it's not nullish) and reach
  // `voice/openai/index.ts` as `Content-Type: ""`, found in review
  // 2026-08-14. Degrades safely today regardless (a non-OK response is
  // caught there and reported as a failed transcription, never a crash or
  // a silent success) — this closes the gap at the source rather than
  // relying on that downstream safety net.
  const mimeType =
    media.mimetype !== null && media.mimetype.length > 0
      ? media.mimetype
      : WHATSAPP_VOICE_NOTE_FALLBACK_MIME_TYPE;
  return {
    mimeType,
    sizeBytes: media.fileSize,
    download: media.buffer,
  };
}

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set([
  "image",
  "video",
  "audio",
  "document",
  "sticker",
]);

function isAttachmentKind(value: string): value is AttachmentKind {
  return ATTACHMENT_KINDS.has(value);
}

/**
 * The generalized counterpart to `extractImageMedia` — same "reads the raw,
 * not-zod-parsed context because the shape carries live methods" reasoning,
 * generalized from `type !== "image"` to any of `ATTACHMENT_KINDS`, matching
 * zaileys' real `MediaAttachment` union (verified against
 * `node_modules/zaileys/dist/events/context.d.ts` — `fileName`/`fileSize`
 * are real fields on that interface, not invented here).
 */
function extractMediaAttachment(raw: unknown): {
  readonly kind: AttachmentKind;
  readonly mimetype: string | null;
  readonly fileName: string | null;
  readonly fileSize: number | null;
  readonly buffer: () => Promise<Buffer>;
} | null {
  if (typeof raw !== "object" || raw === null) return null;
  const media = (raw as { media?: unknown }).media;
  if (typeof media !== "object" || media === null) return null;
  const candidate = media as {
    type?: unknown;
    mimetype?: unknown;
    fileName?: unknown;
    fileSize?: unknown;
    buffer?: unknown;
  };
  if (typeof candidate.type !== "string" || !isAttachmentKind(candidate.type)) {
    return null;
  }
  if (typeof candidate.buffer !== "function") return null;
  if (typeof candidate.mimetype !== "string" && candidate.mimetype !== null) {
    return null;
  }
  return {
    kind: candidate.type,
    mimetype: candidate.mimetype,
    fileName: typeof candidate.fileName === "string" ? candidate.fileName : null,
    fileSize: typeof candidate.fileSize === "number" ? candidate.fileSize : null,
    buffer: candidate.buffer.bind(media) as () => Promise<Buffer>,
  };
}

/**
 * `null` whenever the message carries no media at all, or the vendor's
 * media object doesn't structurally match — degrades safely, never throws,
 * same convention as `toInboundImage`. Unlike `toInboundImage`, there is no
 * mimetype allowlist here — see `InboundAttachment`'s doc comment on why: a
 * blank mimetype still degrades to `null` here (nothing meaningful to
 * archive without knowing the content type), but any non-blank string is
 * accepted, not filtered against a fixed list.
 */
export function toInboundAttachment(raw: unknown): InboundAttachment | null {
  const media = extractMediaAttachment(raw);
  if (!media || media.mimetype === null || media.mimetype.length === 0) {
    return null;
  }
  return {
    kind: media.kind,
    mimeType: media.mimetype,
    fileName: media.fileName,
    fileSize: media.fileSize,
    download: media.buffer,
  };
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
/**
 * Plan 0006 D8. Returns `null` when the payload carries no resolvable
 * `key.remoteJid`/`key.id` — a delete this adapter cannot correlate to
 * anything, same "decline rather than fabricate" posture as
 * `toInboundMessage`'s `roomId === null` case. Also returns `null` for a
 * `deletedFor: "me"` payload as a defense-in-depth second check — the
 * caller (`zaileys/index.ts`) already filters this before calling in, the
 * same "belt and suspenders" pattern that file's `isFromMe` check already
 * uses for `message`.
 *
 * Throws if `remoteJid`/`sender.jid` are JID-shaped strings `toJid` rejects
 * — deliberately, matching `toInboundMessage`'s own convention; the caller
 * wraps this in a try/catch.
 *
 * `providerMessageId` is computed, not read off the payload — see
 * `unique-id.ts`'s own doc comment for why this has to reproduce zaileys'
 * internal hash rather than reading a field it exposes directly.
 */
export function toInboundDelete(payload: ParsedDeletePayload): InboundDelete | null {
  if (payload.deletedFor !== "everyone") return null;
  const remoteJid = payload.key.remoteJid;
  const messageId = payload.key.id;
  if (remoteJid === null || remoteJid === undefined) return null;
  if (messageId === null || messageId === undefined) return null;

  return {
    chatId: toJid(remoteJid),
    providerMessageId: computeZaileysUniqueId({
      remoteJid,
      id: messageId,
      fromMe: payload.key.fromMe === true,
    }),
    deletedByJid: toJid(payload.sender.jid),
    deletedAt: new Date(payload.timestamp),
  };
}

/**
 * Maps each raw @-tagged string onto a `Jid`, dropping (not throwing on) any
 * entry `toJid` rejects — same "degrade safely" convention `toMessageKind`
 * already follows for an unmapped `chatType`, applied here because a
 * malformed single mention string is not a reason to fail normalising the
 * whole message.
 */
export function toMentionedJids(mentions: readonly string[]): Jid[] {
  const jids: Jid[] = [];
  for (const raw of mentions) {
    try {
      jids.push(toJid(raw));
    } catch {
      continue;
    }
  }
  return jids;
}

/**
 * Reads `raw.replied` off the not-zod-parsed context (same reasoning as
 * `extractImageMedia`: this is a live method, not data `messageContextSchema`
 * can validate up front) and wraps it in a `RepliedToAccessor` that validates
 * whatever it resolves to only at call time — `repliedMessageContextSchema`
 * parsed lazily, never at message-arrival time. Returns `null` when the raw
 * context carries no callable `replied` at all (a capability gap, not "not a
 * reply" — the transport-level `null` `InboundMessage.repliedTo` case).
 *
 * A resolved shape that fails `repliedMessageContextSchema` (would mean
 * zaileys handed back something not actually `MessageContext`-shaped)
 * degrades to `null` from the accessor itself, same "not a reply" signal as
 * `replied()` genuinely resolving to `null` — a schema mismatch here isn't a
 * reason to throw out of a lazily-invoked accessor deep in trigger
 * evaluation.
 *
 * **`quoteKey`, added 2026-08-23 (plan 0007 scenario 19).** `resolved` is
 * itself `MessageContext`-shaped — it exposes the same `.message(): WAMessage`
 * method an ordinary inbound context does — so `extractReadReceiptKey` (below)
 * already knows how to pull a real, vendor-neutral key out of it; reused
 * as-is rather than duplicating that extraction. This is the quoted
 * message's own key, present whether zaileys resolved it from a genuine
 * store hit or reconstructed it from the wire's `contextInfo.stanzaId` —
 * either way it is the id the sender is *claiming* to quote, which is
 * exactly what a caller needs to check that claim against
 * `messages.quoteKey` before trusting `isFromMe`/`text` below (see
 * `RepliedToMessage`'s own header note and
 * `transport/repository.ts`'s `resolveGenuineReplyAuthorship`).
 */
export function extractRepliedToAccessor(raw: unknown): RepliedToAccessor | null {
  if (typeof raw !== "object" || raw === null) return null;
  const replied = (raw as { replied?: unknown }).replied;
  if (typeof replied !== "function") return null;
  const boundReplied = replied.bind(raw) as () => Promise<unknown>;
  return async () => {
    const resolved = await boundReplied();
    if (resolved === null || resolved === undefined) return null;
    const parsed = repliedMessageContextSchema.safeParse(resolved);
    if (!parsed.success) return null;
    return {
      isFromMe: parsed.data.isFromMe,
      text: parsed.data.text.length > 0 ? parsed.data.text : null,
      quoteKey: extractReadReceiptKey(resolved),
    };
  };
}

/**
 * Real bug, found live (2026-08-15): `raw` — the original, pre-zod
 * `MessageContext` instance zaileys hands `client.on("message", ...)` — has
 * NO `.key` field at all, plain or otherwise. Verified directly against
 * `node_modules/zaileys/dist/events/context.d.ts`: `MessageContext` exposes
 * `uniqueId`/`chatId`/`roomId`/etc. and a `message(): WAMessage` **method**,
 * never a top-level `key`. The earlier version of this function (Greptile
 * P2's own fix, PR #12) wrongly carried over the *delete* event's payload
 * shape — `DeletePayload` genuinely does have `.key` at its top level, a
 * completely different, distinct shape from an ordinary message's context —
 * and validated `raw` itself against a schema expecting `.key`, which a real
 * `MessageContext` can never satisfy. The result: `readReceiptKey` was
 * silently `null` for every real inbound message, and `markRead` (a no-op
 * on `null`, by design) never actually reached WhatsApp — reproduced
 * exactly as reported: the typing indicator worked (a wholly separate code
 * path), the blue tick never appeared, with the account's own Read Receipts
 * privacy setting confirmed on.
 *
 * The real key lives at `raw.message().key` — `message()` is a live method
 * (Baileys' own `WAMessage`, i.e. `proto.IWebMessageInfo`, which always
 * carries `key: IMessageKey`), so calling it can't be zod-validated any
 * more than `extractImageMedia`'s `media.buffer()` can — same category, not
 * an exception to Greptile's own P2 finding. Only the *result* of that call
 * — `WAMessage.key`, genuinely plain data — goes through
 * `messageWithKeySchema`/`messageKeySchema`, which is exactly the shape
 * this function already had right; it was being handed the wrong object.
 *
 * `id`/`remoteJid` must both be non-empty strings or this returns `null` (a
 * message this adapter can't correlate a read receipt to, same "decline
 * rather than fabricate" convention as `toInboundDelete`). `participant` is
 * `null` when absent — the ordinary DM case, since `remoteJid` alone already
 * identifies the one other party there.
 */
export function extractReadReceiptKey(raw: unknown): InboundMessageKey | null {
  if (typeof raw !== "object" || raw === null) return null;
  const messageFn = (raw as { message?: unknown }).message;
  if (typeof messageFn !== "function") return null;
  const waMessage: unknown = messageFn.call(raw);
  const parsed = messageWithKeySchema.safeParse(waMessage);
  if (!parsed.success) return null;
  const { remoteJid, id, participant } = parsed.data.key;
  if (!remoteJid) return null;
  if (!id) return null;
  return { remoteJid, id, participant: participant ?? null };
}

/**
 * Strips baileys' own device-suffix convention (`<user>:<device>@<domain>` →
 * `<user>@<domain>`) — **only** that one half of what `jidNormalizedUser`
 * does (it also lowercases and strips a leading `+`; this doesn't, since
 * every real JID/lid this codebase has ever observed is already lowercase,
 * digits-only before the `@`, with no `+`  — reimplemented locally rather
 * than adding `baileys` as a new direct dependency for one string operation,
 * AGENTS.md: "do not add a dependency without recording why," this repo
 * already treating zaileys, not baileys, as the vendor boundary, ADR 0002).
 * Not a cross-address-space translation — that's structurally impossible
 * without a live lookup (§2.2 of plan 0009) — only a within-space
 * normalization, the same one `isTagMe`'s own comparison already relies on
 * for the phone-JID case.
 *
 * **A `@lid` value can carry a device suffix — confirmed live, not merely
 * possible in theory.** Pre-deploy, a 446-row `senderLid` sample plus every
 * `@lid` row in `group_participants` plus a 2000-message mention sample all
 * came back with zero colons, which read as "lids don't carry one." **Wrong,
 * or at least incomplete**: the very first production connect after this
 * fix shipped logged `selfLid: "196001486884935:2@lid"` — baileys' own
 * `me.lid`, for *this* account's own connecting device, does carry one.
 * The three things sampled pre-deploy (other people's `senderLid`, resolved
 * `group_participants` rows, and mentions) are apparently normalized
 * upstream somewhere before this codebase ever sees them; `me.lid` from a
 * live connect event is not. The regex below was written generically
 * (strips a suffix off any all-digits local part, regardless of domain) for
 * exactly this reason — not knowing in advance which forms would need it is
 * why it isn't scoped to `@s.whatsapp.net` only, and it turned out to
 * matter for the lid side after all. Confirmed correct against the real
 * value: `normalizeJidLike("196001486884935:2@lid") ===
 * normalizeJidLike("196001486884935@lid")`.
 */
function normalizeJidLike(raw: string): string {
  return raw.replace(/^(\d+):\d+(@.+)$/, "$1$2");
}

/**
 * Plan 0009 §5 — `ctx.isTagMe` alone compares only phone-JID forms
 * (`jidNormalizedUser(selfJid)` against each normalized mention), which
 * structurally cannot match a `@lid`-form mention even when it genuinely
 * targets this account (§2.2's root cause). `selfIdentity.lid`, captured at
 * connect time (`transport/zaileys/index.ts`, since `MessageContext` itself
 * never exposes it — §2.3), closes that gap.
 *
 * Checked against a *set* of every form our own identity can take, both
 * normalized, rather than a bare `mentions.includes(selfLid)` — a first
 * draft did the latter and was wrong: zaileys' own mention array is already
 * `lidMap`-substituted (raw lid → phone JID, when a mapping happens to
 * exist), so a lid-form mention is not guaranteed to *stay* lid-form by the
 * time it reaches here. `ctx.isTagMe` is kept in the OR regardless — belt
 * and suspenders against exactly that uncertainty, at zero cost.
 */
function isMentionedIncludingLid(
  isTagMe: boolean,
  mentions: readonly string[],
  selfIdentity: { readonly jid: string | null; readonly lid: string | null },
): boolean {
  if (isTagMe) return true;
  const selfIdentities = new Set(
    [selfIdentity.jid, selfIdentity.lid]
      .filter((v): v is string => v !== null)
      .map(normalizeJidLike),
  );
  if (selfIdentities.size === 0) return false;
  return mentions.some((m) => selfIdentities.has(normalizeJidLike(m)));
}

export function toInboundMessage(
  ctx: ParsedMessageContext,
  raw: unknown,
  // Required, not defaulted — a first version defaulted this to
  // `{jid: null, lid: null}` so every pre-existing test kept compiling, but
  // that same default would just as silently cover a *future* production
  // call site that forgets to pass it, with no type error and no test
  // failure — reopening the exact bug this parameter exists to close, with
  // nothing to catch it. Caught in adversarial review before shipping.
  // `normalise.test.ts`'s own `NO_SELF_IDENTITY` constant is the test-side
  // equivalent, following this codebase's existing precedent
  // (`permissions.live.test.ts`'s `workspaceAmbientScope`) of making the
  // caller explicit rather than silently covering an omission.
  selfIdentity: { readonly jid: string | null; readonly lid: string | null },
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
    voiceNote: toInboundVoiceNote(ctx.chatType, raw),
    attachment: toInboundAttachment(raw),
    isMentioned: isMentionedIncludingLid(ctx.isTagMe, ctx.mentions, selfIdentity),
    isCommand: ctx.isPrefix,
    mentionedJids: toMentionedJids(ctx.mentions),
    repliedTo: extractRepliedToAccessor(raw),
    sentAt: new Date(ctx.timestamp),
    readReceiptKey: extractReadReceiptKey(raw),
    raw,
  };
}
