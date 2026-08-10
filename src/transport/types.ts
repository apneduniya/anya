/**
 * The `WhatsAppTransport` port and its domain types.
 *
 * This is the entire public surface `transport/` exposes. No code outside
 * `transport/` may import `zaileys` or reference its types (ADR 0002,
 * agents/conventions/vendor-adapters.md rule 1) — every type below is owned by
 * this module and is a closed union or a plain interface, never a reflection of
 * zaileys' `chatType`, its event payloads, or its `AuthStoreBundle` shape.
 */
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
  /** Present only for kinds that carry text-ish content; `null` otherwise. */
  readonly text: string | null;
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
  readonly sentAt: Date;
  /**
   * Opaque archival payload. Only `repository.ts` reads this, and only to
   * produce a sanitised (metadata-only, text stripped) copy for `messages.rawPayload`
   * — see agents/conventions/vendor-adapters.md rule 7 and the schema header comment
   * on `messages` in src/db/schema.ts.
   */
  readonly raw: unknown;
}

export interface SendOptions {
  readonly replyToId?: string;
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
   * Sends a text message. Rejects fast with a `VendorError` (never queues, never
   * blocks) if the socket is not connected — deciding whether to retry is the
   * caller's business, not transport's. See the outbox design in
   * agents/architecture/reconciliation.md case 10 for where retry policy for
   * proactive sends actually belongs (a later phase, not this one).
   */
  send(chatId: Jid, text: string, options?: SendOptions): Promise<SendResult>;

  /**
   * Fetches the current participant list for a group, with admin flags —
   * backs `capabilities.groupAdminFlags`. Used by `identity/`'s periodic sync
   * (`src/identity/sync.ts`), never called per-message: a message from within
   * the group is itself proof of membership, so this is only needed to learn
   * *admin* status, which no per-message event carries.
   */
  getGroupParticipants(groupJid: Jid): Promise<readonly GroupParticipant[]>;
}
