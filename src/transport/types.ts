/**
 * The `WhatsAppTransport` port and its domain types.
 *
 * This is the entire public surface `transport/` exposes. No code outside
 * `transport/` may import `zaileys` or reference its types (ADR 0002,
 * agents/conventions/vendor-adapters.md rule 1) — every type below is owned by
 * this module and is a closed union or a plain interface, never a reflection of
 * zaileys' `chatType`, its event payloads, or its `AuthStoreBundle` shape.
 */
import type { QuoteTarget } from "./quote-target.js";
import type { Jid } from "./jid.js";

export type { Jid } from "./jid.js";

/**
 * Connection lifecycle, as a discriminated union rather than a bare string enum
 * so each status can carry only the data that actually applies to it (a QR
 * string only exists while `awaiting_auth` with `method: "qr"`, etc.) — see
 * agents/conventions/typescript.md on preferring unions over optional-field soup.
 */
export type ConnectionState =
  | { readonly status: "disconnected" }
  | { readonly status: "connecting" }
  | {
      readonly status: "awaiting_auth";
      readonly method: "qr";
      readonly qr: string;
    }
  | {
      readonly status: "awaiting_auth";
      readonly method: "pairing_code";
      readonly code: string;
    }
  | { readonly status: "connected"; readonly since: Date }
  | { readonly status: "reconnecting"; readonly attempt: number }
  /**
   * Terminal — a human must re-pair. See agents/workflows/whatsapp-pairing.md.
   * Covers three distinct causes the adapter treats the same way at this
   * level: zaileys' own QR/pairing-attempt budget exhausted, a fatal
   * disconnect (`logged-out` / `connection-replaced` / `forbidden`), or
   * repeated `bad-session` occurrences within the adapter's tripwire window.
   */
  | { readonly status: "auth_exhausted" };

/**
 * Anya's own canonical message-kind vocabulary, decoupled from zaileys'
 * `chatType` union. `"unsupported"` is the deliberate catch-all for any vendor
 * kind this codebase doesn't yet model — normalisation must never throw on an
 * unrecognised kind, it must degrade to this.
 */
export type MessageKind =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "poll"
  | "sticker"
  | "document"
  | "system"
  | "unsupported";

/**
 * The four image MIME types rocky-proxy's `ImageAttachment` accepts
 * (verified against `vendor/rocky-proxy/core/src/messages.ts`) — a closed
 * union, not a bare `string`, so a mimetype the model can't actually be
 * shown never reaches that far. `normalise.ts` maps a vendor's raw mimetype
 * string onto this with a guard, dropping (not casting) anything outside it.
 */
export type SupportedImageMimeType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/**
 * An inbound image, present only when `kind === "image"`. `download()` is
 * lazy on purpose — ADR 0011-adjacent reasoning: don't spend bandwidth
 * downloading an image for a message the trigger gate is about to discard
 * unaddressed. Never the vendor's own media-attachment type (zaileys'
 * `MediaAttachment` carries a dozen fields — caption, fileName, ptt, a
 * `stream()` accessor — this codebase doesn't use for images specifically).
 */
export interface InboundImage {
  readonly mimeType: SupportedImageMimeType;
  download(): Promise<Buffer>;
}

/**
 * An inbound WhatsApp voice note — a real push-to-talk (`ptt`) recording,
 * never a shared audio file (a music clip, a forwarded podcast segment). The
 * two are the same `kind: "audio"` at the `MessageKind` level and the same
 * underlying zaileys `MediaAttachment` shape; `ptt` (verified against
 * `node_modules/zaileys/dist/events/context.d.ts` — a real field on that
 * interface, not invented here) is the only signal distinguishing "someone
 * held the mic button" from "someone shared an audio file," and it is read
 * only here, never exposed on `InboundAttachment` — that type stays generic
 * archival capture for every `AttachmentKind`, this one is specifically
 * "worth attempting a transcription for."
 *
 * `mimeType` is a plain string, never a closed union the way `InboundImage`'s
 * is: WhatsApp voice notes are consistently `audio/ogg; codecs=opus` in
 * practice, confirmed empirically 2026-08-14 by sending a real ogg/opus file
 * to OpenAI's own transcription endpoint (`voice/openai/index.ts`'s header
 * comment has the full verification), but there is no vision-API-style fixed
 * accepted-list to allowlist against the way images have — the transcriber
 * itself is the thing that accepts or rejects a mimetype, at call time.
 *
 * `sizeBytes` backs `turn.ts`'s pre-flight length cap (`MAX_VOICE_NOTE
 * _BYTES`) — deliberately a byte-size proxy for duration, not an exact
 * duration in seconds, because zaileys' `MediaAttachment` carries no duration
 * field at all (verified against the same `context.d.ts`), and computing a
 * real one would mean either shelling out to `ffprobe` (a new, otherwise
 * unneeded system binary dependency) or hand-parsing the Ogg container's
 * granule position — both rejected as more machinery than a policy cap
 * needs. `download()` is lazy, same reasoning as `InboundImage.download()`:
 * never fetched until the trigger gate has already decided this message is
 * addressed to Anya.
 */
export interface InboundVoiceNote {
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  download(): Promise<Buffer>;
}

/** Every media kind zaileys' real `MediaAttachment.type` union actually
 * carries (verified against `node_modules/zaileys/dist/events/context.d.ts`
 * while building the chat archive — `type: 'image' | 'video' | 'audio' |
 * 'document' | 'sticker'`), not assumed from documentation. */
export type AttachmentKind = "image" | "video" | "audio" | "document" | "sticker";

/**
 * The generalized inbound attachment — every media kind, for archival
 * capture (the chat/attachment archive), distinct from `InboundImage`
 * above (vision-specific, a closed mimetype union, only ever downloaded
 * post-trigger). `mimeType` here is a plain string, not a closed union: this
 * is for storing whatever was actually sent, not for feeding a vision API
 * with a fixed accepted-type list — the two constraints are genuinely
 * different, so they stay two different types rather than one type serving
 * both masters.
 *
 * `download()` here may be called independently of, and in addition to,
 * `InboundImage.download()` on the same message — confirmed safe by reading
 * zaileys' actual implementation (not assumed): each call re-invokes
 * Baileys' `downloadMediaMessage` fresh against the message's own
 * encryption keys, not a single-use stream tied to one JS object, so
 * calling it twice costs a second network fetch, never a "stream already
 * consumed" error or an empty second result.
 */
export interface InboundAttachment {
  readonly kind: AttachmentKind;
  readonly mimeType: string;
  readonly fileName: string | null;
  readonly fileSize: number | null;
  download(): Promise<Buffer>;
}

/**
 * The quoted message a reply resolves to, once fetched — see
 * `RepliedToAccessor`'s own doc comment for why this is lazy.
 *
 * **`isFromMe`/`text` are the vendor's own claim, not verified truth —
 * corrected 2026-08-23, plan 0007 scenario 19.** The previous version of
 * this comment said the opposite ("the resolved quoted context already
 * carries its own authorship"), which was true only on a store hit; when
 * zaileys' own message store misses (the common case here — `createClient`
 * configures none), it resolves `isFromMe`/`text` straight from the wire's
 * `contextInfo.participant`/`quotedMessage`, both entirely attacker-
 * controlled. A sender can forge "Anya said X" with no @mention and no
 * command. `quoteKey` below is what makes that checkable: it is the quoted
 * message's own real, vendor-neutral key (same shape as
 * `InboundMessage.readReceiptKey`), and `transport/repository.ts`'s
 * `resolveGenuineReplyAuthorship` correlates it against this codebase's own
 * `messages.quoteKey` column to answer authorship from what was actually
 * recorded, never from the wire's claim. `agent/triggers.ts`'s
 * `createReplyToAnyaRule` is the one caller that treats this as a security
 * decision and is the one required to go through that correlation —
 * `isFromMe`/`text` here must not be trusted directly for that purpose.
 */
export interface RepliedToMessage {
  readonly isFromMe: boolean;
  /** `null` when the quoted message had no text (an image, a poll, ...). */
  readonly text: string | null;
  /**
   * The quoted message's own real key — `null` when the adapter couldn't
   * produce one (a capability gap, or a resolved quote with no addressable
   * key at all). Feed this to `resolveGenuineReplyAuthorship` before trusting
   * `isFromMe`/`text` above for anything security-relevant; see this
   * interface's own header note.
   */
  readonly quoteKey: InboundMessageKey | null;
}

/**
 * Resolves the message this one is a WhatsApp reply-quote of, or `null` if it
 * isn't a reply at all. Lazy, matching the existing `InboundImage.download()`/
 * `InboundVoiceNote.download()` convention: don't pay for it on a message
 * nothing downstream needs it for. Verified cheap in practice — zaileys'
 * real (bundled, not just `.d.ts`) implementation reads `contextInfo
 * .quotedMessage`, content WhatsApp's own protocol embeds directly in the
 * reply's payload, falling back to an in-memory store lookup — no live
 * network round-trip on the common path.
 */
export type RepliedToAccessor = () => Promise<RepliedToMessage | null>;

export interface InboundMessage {
  /**
   * Provider-supplied message id, if the vendor exposed one. Nullable — some
   * message kinds may not carry a stable id; `repository.ts` treats a null id
   * as "no dedup protection for this row" rather than a hard failure.
   */
  readonly id: string | null;
  readonly chatId: Jid;
  readonly senderJid: Jid;
  readonly senderName: string | null;
  readonly isGroup: boolean;
  readonly kind: MessageKind;
  /** Present only for kinds that carry text-ish content; `null` otherwise.
   * An image with no caption is `null` here — check `image`, not `text`,
   * before deciding a message has nothing for Anya to respond to. */
  readonly text: string | null;
  /** Present only when `kind === "image"` and the vendor's mimetype mapped
   * onto a `SupportedImageMimeType`; `null` for every other kind, and also
   * `null` for an image whose mimetype didn't map (degrades safely, same
   * "unsupported" convention as `MessageKind`, never a thrown error). */
  readonly image: InboundImage | null;
  /** Present only when `kind === "audio"` and the vendor's own `ptt` flag was
   * `true` — a real voice note, never a shared audio file. `null` for every
   * other kind, and also `null` for a non-`ptt` audio message (still reachable
   * generically through `attachment` below for archival, just not through
   * this field, since transcribing a shared song clip has no value and would
   * spend real per-minute cost for nothing — see `InboundVoiceNote`'s own
   * doc comment). */
  readonly voiceNote: InboundVoiceNote | null;
  /** Present for any of `AttachmentKind`, independent of `image` above — see
   * `InboundAttachment`'s doc comment on why these are two separate fields
   * rather than one serving both the vision and archival use cases. `null`
   * for kinds with no media at all (text, poll, system, unsupported), and
   * also `null` when the vendor's media object doesn't structurally match
   * (same degrade-safely convention as everything else in this file). */
  readonly attachment: InboundAttachment | null;
  /** Raw "was Anya tagged" signal. transport makes no decision from this — it is
   * the trigger-gate's input (phase 3), not transport's business. */
  readonly isMentioned: boolean;
  /**
   * Raw "does this start with the configured command prefix" signal (e.g.
   * `/status`), computed by the adapter from `config.whatsapp.commandPrefix` —
   * transport makes no decision from this either. Together with `isMentioned`
   * it is `identity/`'s trigger-gate input (`src/identity/trigger.ts`).
   */
  readonly isCommand: boolean;
  /**
   * Every @-tagged JID on this message, Anya's own included when present —
   * distinct from `isMentioned` (specifically "was Anya tagged"). Used by
   * `agent/triggers.ts`'s `createReplyToAnyaRule` as a free pre-filter: an
   * explicit @-mention of someone else is a stronger, already-computed signal
   * of the real addressee than a reply-quote to Anya is of her, so that rule
   * skips its classifier call outright when this contains any JID other than
   * Anya's own.
   */
  readonly mentionedJids: readonly Jid[];
  /**
   * `null` when this transport/message shape has no such capability at all
   * (the `fake`/`mock` adapters, until they add it) — a structurally
   * different absence from the accessor resolving to `null` at call time
   * (which means "not a reply", once actually checked). Callers must
   * distinguish "can't tell" from "checked, and no").
   */
  readonly repliedTo: RepliedToAccessor | null;
  readonly sentAt: Date;
  /**
   * The minimal, vendor-neutral key needed to send a real read receipt (the
   * blue tick) for this specific message — `null` when the adapter can't
   * produce one (a fabricated/test message, or a vendor shape this adapter
   * doesn't recognise). Deliberately not the vendor's own message-key type
   * (rule 11) and deliberately not reused from `id` above: `id` is a one-way
   * hash (`unique-id.ts`'s `computeZaileysUniqueId`) kept for dedup/delete
   * correlation, and cannot be reversed back into the real id a read-receipt
   * call needs. `markRead` is the one consumer.
   */
  readonly readReceiptKey: InboundMessageKey | null;
  /**
   * Opaque archival payload. Only `repository.ts` reads this, and only to
   * produce a sanitised (metadata-only, text stripped) copy for `messages.rawPayload`
   * — see agents/conventions/vendor-adapters.md rule 7 and the schema header comment
   * on `messages` in src/db/schema.ts.
   */
  readonly raw: unknown;
}

/**
 * The vendor-neutral triple (+ optional group sender) a real read-receipt
 * call needs — never the vendor's own message-key type (rule 11). `participant`
 * is `null` outside a group (WhatsApp's read-receipt protocol only needs it to
 * disambiguate which group member's message is being acknowledged; a DM's
 * `remoteJid` already identifies the one other party).
 */
export interface InboundMessageKey {
  readonly remoteJid: string;
  readonly id: string;
  readonly participant: string | null;
}

/**
 * Someone deleted one of their own messages for everyone in the chat —
 * plan 0006 D8, the trigger for auto-forgetting any memory solely sourced
 * from that message.
 *
 * Deliberately carries no raw "deleted for me / deleted for everyone" flag:
 * that filter is adapter-level normalisation, the same way `isFromMe`
 * filtering already lives in the adapter rather than the port. A "deleted
 * for me" event — the deleter's own client-side hide, not a real retraction
 * — never reaches this port at all; every `InboundDelete` an adapter emits
 * already passed that filter.
 */
export interface InboundDelete {
  readonly chatId: Jid;
  /** The same id `InboundMessage.id` carried for the original message —
   * correlate via `(chatId, providerMessageId)`, the composite-unique key
   * `messages` is already keyed on. */
  readonly providerMessageId: string;
  /** Who performed the delete. For a group, this is not necessarily the
   * original message's author — a group admin can delete-for-everyone a
   * message they didn't send. Callers must compare this against the
   * original message's own recorded sender before treating a deletion as
   * that person retracting their own words; this port makes no such
   * judgement itself. */
  readonly deletedByJid: Jid;
  readonly deletedAt: Date;
}

export interface SendOptions {
  /**
   * Send this as a WhatsApp reply-quote of the given message.
   *
   * Replaces the earlier `replyToId?: string`, which was accepted by the port
   * and wired by nothing — a bare id cannot identify a message to WhatsApp,
   * which needs the chat, the author and the direction too. `QuoteTarget`
   * carries what is actually required, and `resolveQuoteTarget` is the only
   * sanctioned way to build one, so the "this row is unquotable" rules live in
   * one tested place rather than at each call site.
   *
   * Adapters declaring `replyQuotes: false` must ignore this and send the
   * message unquoted rather than throwing — see `TransportCapabilities`.
   */
  readonly replyTo?: QuoteTarget;
  readonly mentions?: readonly Jid[];
}

export interface SendResult {
  readonly providerMessageId: string | null;
}

/**
 * Where WhatsApp session credentials live. A closed union, not zaileys'
 * `AuthStoreBundle` type — so the file-vs-Postgres decision (ADR 0007) stays a
 * one-function change inside `zaileys/client.ts`, never a change to this port
 * or to any caller of it. Only the `"file"` variant exists today; a `"postgres"`
 * variant is the named revisit path in ADR 0007, added behind this same union.
 */
export type AuthStoreConfig = { readonly kind: "file"; readonly dir: string };

/**
 * What a `WhatsAppTransport` implementation actually supports. Declared as
 * flags, never as a `throw new Error("not implemented")` — see
 * agents/conventions/vendor-adapters.md rule 4. A hand-rolled `baileys`-direct
 * adapter (ADR 0002's named fallback) could legitimately ship with some of
 * these `false` on day one; callers must check the flag, not assume.
 */
export interface TransportCapabilities {
  readonly pollDecoding: boolean;
  readonly buttons: boolean;
  readonly pairingCodeAuth: boolean;
  readonly fetchHistory: boolean;
  readonly groupAdminFlags: boolean;
  /** Can `sendSticker` actually deliver one? */
  readonly stickers: boolean;
  /** Can `sendAttachment` actually deliver one? */
  readonly attachments: boolean;
  /** Can `deleteMessage` actually unsend for everyone? A `false` here is not a
   * degraded mode to work around — `handle-message.ts` says out loud that it
   * could not unsend, because silently failing to retract a leak is worse than
   * admitting it. */
  readonly deleteForEveryone: boolean;
  /** Can `markRead` actually send a real read receipt (the blue tick) to the
   * sender? A `false` here (or a `null` `InboundMessage.readReceiptKey`) means
   * silently doing nothing — there is no degraded substitute, and marking a
   * message read is cosmetic, never something a caller should have to handle
   * failing. */
  readonly readReceipts: boolean;
  /** Whether `send` honours `SendOptions.replyTo` and produces a real
   * WhatsApp reply-quote. `false` means quotes are silently dropped, not that
   * `send` fails. */
  readonly replyQuotes: boolean;
  /** Whether `reactToMessage` does anything. Separate from `replyQuotes`
   * despite both needing the same message key: an adapter can plausibly
   * support one and not the other, and callers must check the flag they
   * actually depend on (vendor-adapters.md rule 4). */
  readonly reactions: boolean;
  /** Can `setTyping` actually show a "typing…"/"recording…" indicator? */
  readonly typingIndicator: boolean;
}

/** Options for `sendAttachment` — a `caption` is meaningful for
 * image/video/document; `fileName` is meaningful (indeed, mandatory
 * downstream — WhatsApp's own document-message shape requires one) only
 * for `kind: "document"`. Neither applies to `sticker`; the adapter simply
 * ignores whichever doesn't apply to the given kind rather than rejecting
 * the call — see `AttachmentKind`'s doc comment on why send and capture
 * share this vocabulary. */
export interface SendAttachmentOptions {
  readonly caption?: string;
  readonly fileName?: string;
}

/**
 * One group participant, as `identity/`'s sync needs it — never the vendor's
 * own participant shape (Baileys' `GroupParticipant` carries a dozen fields we
 * don't use, under a `Contact & {...}` type this module has no business
 * knowing about).
 */
export interface GroupParticipant {
  readonly jid: Jid;
  readonly isAdmin: boolean;
}

/**
 * The port. `transport/` owns "WhatsApp connect/reconnect, auth-state
 * persistence, inbound normalisation, outbound send" (docs/architecture.md §3)
 * and must not know about agents, rules, or social platforms — nothing here
 * exposes a "should I reply" decision; that belongs above this module entirely.
 */
export interface WhatsAppTransport {
  readonly capabilities: TransportCapabilities;

  /** Connects (or resumes a persisted session) and begins emitting events. */
  start(): Promise<void>;

  /** Idempotent. Safe to call more than once, including on an already-stopped transport. */
  stop(): Promise<void>;

  /** Returns an unsubscribe function so multiple callers (the phase-2 echo
   * scaffold today, `identity/`'s trigger gate in phase 3) can both listen
   * without transport needing to know how many callers exist. */
  onMessage(handler: (message: InboundMessage) => void): () => void;
  onStateChange(handler: (state: ConnectionState) => void): () => void;
  /**
   * Fires when someone deletes-for-everyone a message they themselves sent
   * (plan 0006 D8). Never fires for a "delete for me" — see `InboundDelete`'s
   * own doc comment. An adapter that cannot detect deletion at all is free to
   * never call any registered handler; there is no capability flag for this
   * because nothing downstream treats its absence as an error, only as
   * "nothing to forget automatically here."
   */
  onDelete(handler: (event: InboundDelete) => void): () => void;

  /**
   * Sends a text message. Rejects fast with a `VendorError` (never queues, never
   * blocks) if the socket is not connected — deciding whether to retry is the
   * caller's business, not transport's. `tools/automations/`'s firings are
   * currently best-effort (a failed send is logged, not retried); a retry-safe
   * outbox was designed for this once (`agents/architecture/reconciliation.md`
   * case 10) but that schema was removed 2026-08-14, never having been wired to
   * a writer — revisit if guaranteed delivery is ever actually needed.
   */
  send(chatId: Jid, text: string, options?: SendOptions): Promise<SendResult>;

  /**
   * Sends a sticker — a WebP image buffer, already sticker-shaped (this
   * codebase's own sticker assets, `agent/persona/stickers/`, ship
   * pre-made; this method never generates or converts one). Backs
   * `capabilities.stickers`; callers must check the flag rather than assume
   * every adapter supports it (rule 4, same as every other capability
   * here). Rejects fast, same posture as `send()`, if not connected.
   */
  /**
   * Deletes one of Anya's **own** previously-sent messages for everyone in the
   * chat, backing the `[[retract]]` marker (`agent/retract-marker.ts`).
   *
   * `providerMessageId` is the id `send`/`sendSticker` returned, which is why
   * `SendResult` carries one at all. The adapter reconstructs whatever key shape
   * its vendor needs; no vendor type crosses this boundary (rule 11).
   *
   * Resolves `false` rather than throwing when the platform refuses — most often
   * because the message is older than WhatsApp's unsend window. That window is
   * deliberately **not** modelled here: published figures disagree (48h / 60h /
   * 68h across sources, none authoritative) and it is WhatsApp's to change, so
   * this attempts the delete and reports what happened instead of pre-judging it
   * against a constant this codebase would have guessed.
   */
  deleteMessage(chatId: Jid, providerMessageId: string): Promise<boolean>;

  sendSticker(
    chatId: Jid,
    source: Buffer,
    options?: { readonly animated?: boolean },
  ): Promise<SendResult>;

  /**
   * Sends a real attachment — an image/video/audio/document/sticker Anya
   * is handing back, e.g. something `tools/archive/`'s `send_attachment`
   * tool retrieved from the chat archive. Backs `capabilities.attachments`;
   * callers must check the flag rather than assume every adapter supports
   * it (rule 4, same as `stickers`). Rejects fast, same posture as
   * `send()`/`sendSticker()`, if not connected.
   */
  sendAttachment(
    chatId: Jid,
    kind: AttachmentKind,
    body: Buffer,
    mimeType: string,
    options?: SendAttachmentOptions,
  ): Promise<SendResult>;

  /**
   * Sends a real read receipt (the blue tick the sender sees) for this one
   * message — backs `capabilities.readReceipts`. Best-effort, deliberately:
   * never throws and never returns anything to check, because a failed read
   * receipt is cosmetic, not a reason to interrupt a turn that would
   * otherwise succeed. A no-op when `message.readReceiptKey` is `null` (the
   * adapter couldn't produce one) or the capability is `false`; callers
   * should still check the flag before bothering to call this at all, same
   * posture as every other capability-gated method here.
   */
  markRead(message: InboundMessage): Promise<void>;

  /**
   * Shows (or refreshes) a presence indicator in one chat — backs
   * `capabilities.typingIndicator`. `"composing"` is the ordinary "typing…"
   * state, `"recording"` its voice-note equivalent; WhatsApp itself expires
   * either after roughly 10 seconds if nothing refreshes it, so a caller
   * driving a long-running turn is expected to call this again periodically
   * rather than once. `"paused"` clears it immediately rather than waiting
   * out that expiry — used once a reply is about to be sent, so the
   * indicator doesn't visibly linger past the point it stopped being true.
   * Best-effort, same posture as `markRead`: never throws.
   */
  setTyping(chatId: Jid, presence: "composing" | "recording" | "paused"): Promise<void>;

  /**
   * Fetches the current participant list for a group, with admin flags —
   * backs `capabilities.groupAdminFlags`. Used by `identity/`'s periodic sync
   * (`src/identity/sync.ts`), never called per-message: a message from within
   * the group is itself proof of membership, so this is only needed to learn
   * *admin* status, which no per-message event carries.
   */
  getGroupParticipants(groupJid: Jid): Promise<readonly GroupParticipant[]>;
}
