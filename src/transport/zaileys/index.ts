/**
 * `createZaileysTransport` — the only export from this directory, and the only
 * place in the whole codebase besides `client.ts`/`schema.ts`/`normalise.ts`/
 * `errors.ts` that may import `zaileys` (AGENTS.md rule 11, enforced by
 * `.oxlintrc.json`'s restricted-import rule).
 *
 * Wires zaileys' events onto the `WhatsAppTransport` port: normalises and
 * forwards messages, classifies and logs disconnects, and tracks the
 * `bad-session` tripwire (agents/architecture/lifecycle-and-guardrails.md-style
 * reasoning: a rule the model doesn't get a vote in — repeated corrupted-creds
 * disconnects call for a clean stop, not another retry).
 */
import qrcodeTerminal from "qrcode-terminal";
import { isLidJid } from "zaileys";
import type { Logger } from "../../lib/logger.js";
import { isJid, toJid } from "../jid.js";
import type { QuoteTarget } from "../quote-target.js";
import type {
  AuthStoreConfig,
  ConnectionState,
  GroupParticipant,
  InboundDelete,
  InboundMessage,
  SendAttachmentOptions,
  SendOptions,
  SendResult,
  WhatsAppTransport,
} from "../types.js";
import { createClient } from "./client.js";
import { classifyDisconnectFailure, createBadSessionCounter, toVendorError } from "./errors.js";
import { toInboundDelete, toInboundMessage } from "./normalise.js";
import { deletePayloadSchema, messageContextSchema } from "./schema.js";

export interface ZaileysTransportConfig {
  readonly authMethod: "pairing" | "qr";
  readonly phoneNumber?: string;
  readonly authStore: AuthStoreConfig;
  readonly commandPrefix: string;
}

export interface ZaileysTransportDeps {
  readonly log: Logger;
}

/** How many `bad-session` disconnects, within what window, mean "stop trusting the retry." */
const BAD_SESSION_THRESHOLD = 3;
const BAD_SESSION_WINDOW_MS = 10 * 60 * 1000;

/** Passed to zaileys' own `presence.typing()`/`.recording()` as the auto-clear
 * window — a safety net under a caller's own refresh loop (`turn.ts`), not the
 * primary clearing mechanism. Longer than any reasonable refresh interval, so
 * a healthy loop never lets this fire; short enough that a crashed/hung turn
 * doesn't leave "typing…" showing for more than a few seconds past it. */
const TYPING_AUTO_CLEAR_MS = 15_000;

/**
 * `QuoteTarget` (vendor-neutral, from the port) to a full pseudo-`WAMessage`:
 * zaileys' `reply()` and `reactToMessage()` both want a key, but `reply()`
 * specifically needs a `message` alongside it, and this function's own
 * previous version — which returned a bare key — did not supply one.
 *
 * **That was a fatal, found-in-review bug, not a stylistic gap.** zaileys'
 * `reply()` wraps a bare key as `{ key }` with no `message` property. Baileys'
 * `generateWAMessageFromContent` then calls
 * `normalizeMessageContent(quoted.message)` → `undefined`,
 * `getContentType(undefined)` → `undefined`, then indexes into it —
 * `TypeError: Cannot read properties of undefined (reading 'undefined')` —
 * before `relayMessage` is ever reached. Every quoted send threw. Confirmed by
 * running baileys 7.0.0-rc14 directly and reading `messages-send.js`'s own
 * `generateWAMessageFromContent`.
 *
 * The fix is not "build a real `WAMessage`" — this codebase stores a redacted
 * `rawPayload`, never a reconstructable one — it is that baileys only needs
 * *something* with a valid content-type key to compute `msgType` from
 * (`getContentType` just looks for a `conversation`/`*Message` property; an
 * empty string value does not stop it matching). `{ conversation: text }` is
 * exactly that, built from `QuoteTarget.text` — the real text that was really
 * said, minimally re-wrapped, not fabricated.
 *
 * The returned object is passed to `reply()` **whole**, not just its `.key` —
 * zaileys' own dispatch (`"key" in e ? e : { key: e }`) uses an object as-is
 * when it already has a `.key` property, which is what makes the `message`
 * field here actually reach baileys instead of being dropped the way a bare
 * key was.
 *
 * `WAMessageKey`/`WAMessage` are declared structurally rather than imported:
 * both live in `baileys`, zaileys' own transitive dependency and not this
 * project's — importing either would add an undeclared direct dependency on a
 * package `package.json` never asked for, pinned to whatever version zaileys
 * happens to resolve. Declared structurally, TypeScript still checks the
 * literal against whatever `reply()` actually accepts at the call site, which
 * is the assurance that matters — and it does, which is how the shape below is
 * known correct rather than assumed.
 *
 * No `selfJid` parameter, unlike the previous version. Confirmed dead code by
 * reading baileys' own `messages-send.js`: `userJid` there is
 * `authState.creds.me.id`, read directly off the live connection inside
 * baileys' socket layer — never something a caller supplies. `fromMe: true`
 * alone is sufficient; baileys substitutes its own connected identity and a
 * `participant` value would be inert for that case, which is also why
 * `resolveQuoteTarget` never sets one for a self-quote.
 */
export interface QuotedMessage {
  key: {
    remoteJid: string;
    id: string;
    fromMe?: boolean;
    participant?: string;
  };
  message: { conversation: string };
}

export function toQuotedMessage(target: QuoteTarget): QuotedMessage {
  return {
    key: {
      remoteJid: target.remoteJid,
      id: target.id,
      fromMe: target.fromMe,
      ...(target.participant !== null ? { participant: target.participant } : {}),
    },
    message: { conversation: target.text },
  };
}

export function createZaileysTransport(
  config: ZaileysTransportConfig,
  deps: ZaileysTransportDeps,
): WhatsAppTransport {
  const { log } = deps;
  const client = createClient({
    authMethod: config.authMethod,
    ...(config.phoneNumber !== undefined ? { phoneNumber: config.phoneNumber } : {}),
    authStore: config.authStore,
    commandPrefix: config.commandPrefix,
  });

  const messageHandlers = new Set<(message: InboundMessage) => void>();
  const deleteHandlers = new Set<(event: InboundDelete) => void>();
  const stateHandlers = new Set<(state: ConnectionState) => void>();
  const badSessionCounter = createBadSessionCounter({
    threshold: BAD_SESSION_THRESHOLD,
    windowMs: BAD_SESSION_WINDOW_MS,
  });

  let state: ConnectionState = { status: "disconnected" };
  function setState(next: ConnectionState): void {
    state = next;
    for (const handler of stateHandlers) handler(next);
  }

  /**
   * Anya's own identity in both address spaces — plan 0009 §5. `selfJid` is
   * captured for this purpose only (§2.3's header note on `toQuotedMessage`
   * not needing one still holds; this is a separate, new use). `selfLid` is
   * what `isTagMe` (`normalise.ts`'s `toInboundMessage`) needs and zaileys'
   * own `MessageContext` never exposes — captured here, the one place this
   * codebase is allowed to read a raw `Contact`-shaped connect event
   * (AGENTS.md rule 11 / ADR 0002).
   */
  let selfIdentity: { jid: string | null; lid: string | null } = { jid: null, lid: null };

  client.on("connect", ({ me }) => {
    selfIdentity = { jid: me.id, lid: me.lid ?? null };
    if (selfIdentity.lid === null) {
      // Mirrors the #54 `group_participants` precedent exactly: a direct
      // field first, a live cache-backed call as fallback, never a
      // synchronous requirement — `isMentioned` degrades to `isTagMe` alone
      // (plan 0009 §5 scenario 5) for any message handled before this
      // resolves, or forever if it never does.
      client
        .pnToLid(me.id)
        .then((resolved) => {
          if (resolved !== null) selfIdentity = { ...selfIdentity, lid: resolved };
        })
        .catch((err: unknown) => {
          log.warn({ err }, "transport: pnToLid fallback for our own identity failed");
        });
    }
    log.info({ selfJid: me.id, selfLid: selfIdentity.lid }, "transport: connected");
    setState({ status: "connected", since: new Date() });
  });

  client.on("qr", ({ qrString }) => {
    // Should never fire under authType: "pairing" — logged in case config drifts.
    log.info("transport: QR ready, scan to pair");
    // Rendered straight to stdout, bypassing pino, same reasoning
    // `client.ts`'s own `qrTerminal: false` comment already gives for the
    // pairing-code log line: an ASCII QR block is a human-facing terminal
    // artifact for a person to scan with a phone camera, not structured log
    // data — there is nothing meaningful for a JSON log line to carry here
    // beyond the fact that it happened (already logged above).
    // `qrcode-terminal`'s own default behaviour (no callback) is to print via
    // `console.log` itself; passing a callback here keeps that print funneled
    // through this codebase's own `process.stdout.write` convention instead
    // (`scripts/mock-whatsapp.ts`/`scripts/inspect-mcp-tools.ts`; `no-console`
    // blocks `console.*`, not this).
    qrcodeTerminal.generate(qrString, { small: true }, (rendered) => {
      process.stdout.write(`\n${rendered}\n`);
    });
    setState({ status: "awaiting_auth", method: "qr", qr: qrString });
  });

  client.on("pairing-code", ({ code }) => {
    // Intentionally logged at `info`, not redacted: this is the ONLY way an
    // operator on a headless SSH-only box retrieves it (see
    // agents/workflows/whatsapp-pairing.md). Unlike the phone number, a
    // pairing code is single-use and short-lived by zaileys' own authGuard
    // cooldown, so it is treated like an OTP prompt, not a standing credential.
    log.info(
      { code },
      "transport: pairing code ready — enter this on the dedicated SIM's WhatsApp (Linked Devices > Link with phone number)",
    );
    setState({ status: "awaiting_auth", method: "pairing_code", code });
  });

  client.on("reconnecting", ({ attempt, delayMs, reason }) => {
    log.warn({ attempt, delayMs, reason }, "transport: reconnecting");
    setState({ status: "reconnecting", attempt });
  });

  client.on("auth-exhausted", ({ kind, attempts, max }) => {
    log.fatal(
      { kind, attempts, max },
      "transport: auth attempts exhausted — see agents/workflows/whatsapp-pairing.md#re-pairing",
    );
    setState({ status: "auth_exhausted" });
  });

  client.on("error", ({ error }) => {
    const vendorError = toVendorError(error, { event: "error" });
    log.error({ err: vendorError }, "transport: zaileys reported an error");
  });

  client.on("disconnect", ({ reason, willReconnect }) => {
    const failure = classifyDisconnectFailure(reason);
    const vendorError = toVendorError(new Error(`disconnected: ${reason}`), {
      event: "disconnect",
      reason,
      willReconnect,
    });

    if (reason === "bad-session") {
      const now = new Date();
      badSessionCounter.record(now);
      if (badSessionCounter.tripped(now)) {
        log.fatal(
          { reason, failure: vendorError.failure },
          `transport: fatal disconnect (repeated bad-session) — see agents/workflows/whatsapp-pairing.md#re-pairing`,
        );
        setState({ status: "auth_exhausted" });
        // Stop trusting zaileys' own retry — repeated bad-session means the
        // creds are corrupted and no amount of retrying fixes that.
        void client.disconnect().catch((err: unknown) => {
          log.warn({ err }, "transport: error while stopping after bad-session threshold");
        });
        return;
      }
      log.error(
        { reason, failure: vendorError.failure },
        "transport: disconnected (bad-session, retrying)",
      );
      return;
    }

    if (failure === "unauthorized") {
      // logged-out / connection-replaced / forbidden — zaileys will not
      // reconnect and has already cleared local auth.
      log.fatal(
        { reason, failure: vendorError.failure },
        `transport: fatal disconnect (${reason}) — see agents/workflows/whatsapp-pairing.md#re-pairing`,
      );
      setState({ status: "auth_exhausted" });
      return;
    }

    if (failure === "rate_limited") {
      log.warn(
        { reason },
        "transport: rate-limited — expect a multi-minute delay before reconnect",
      );
    } else {
      log.warn({ reason, willReconnect }, "transport: disconnected, reconnect expected");
    }
    setState({ status: "disconnected" });
  });

  client.on("message", (ctx) => {
    if (ctx.isFromMe) return; // defense-in-depth alongside zaileys' own default ignoreMe: true

    const parsed = messageContextSchema.safeParse(ctx);
    if (!parsed.success) {
      const vendorError = toVendorError(parsed.error, { event: "message" });
      log.error(
        { err: vendorError },
        "transport: dropping a message that failed schema validation",
      );
      return;
    }

    let message: InboundMessage | null;
    try {
      message = toInboundMessage(parsed.data, ctx, selfIdentity);
    } catch (cause) {
      const vendorError = toVendorError(cause, { event: "message" });
      log.error({ err: vendorError }, "transport: dropping a message that failed normalisation");
      return;
    }

    if (message === null) {
      log.warn(
        { senderId: parsed.data.senderId },
        "transport: dropping a message with no resolvable chat id",
      );
      return;
    }

    for (const handler of messageHandlers) handler(message);
  });

  client.on("delete", (payload) => {
    const parsed = deletePayloadSchema.safeParse(payload);
    if (!parsed.success) {
      const vendorError = toVendorError(parsed.error, { event: "delete" });
      log.error(
        { err: vendorError },
        "transport: dropping a delete event that failed schema validation",
      );
      return;
    }

    // `'me'`-only deletes never reach a handler at all — see `InboundDelete`'s
    // own doc comment. `toInboundDelete` also checks this (defense in depth,
    // same posture as `isFromMe` above), so this is the first of two guards.
    if (parsed.data.deletedFor !== "everyone") return;

    let event: InboundDelete | null;
    try {
      event = toInboundDelete(parsed.data);
    } catch (cause) {
      const vendorError = toVendorError(cause, { event: "delete" });
      log.error(
        { err: vendorError },
        "transport: dropping a delete event that failed normalisation",
      );
      return;
    }

    if (event === null) {
      log.warn("transport: dropping a delete event with no resolvable key");
      return;
    }

    for (const handler of deleteHandlers) handler(event);
  });

  return {
    capabilities: {
      pollDecoding: true,
      buttons: true,
      pairingCodeAuth: true,
      // The library supports history-sync; this adapter deliberately does not
      // subscribe to it this phase (see docs/decisions/0007 and the module
      // skeleton's history-sync note) — the flag describes the library, not
      // our current wiring.
      fetchHistory: true,
      groupAdminFlags: true,
      stickers: true,
      attachments: true,
      deleteForEveryone: true,
      readReceipts: true,
      // Wired: `send` attaches `builder.reply(key)` whenever a complete key can
      // be built from `SendOptions.replyTo`, and sends unquoted when it cannot.
      replyQuotes: true,
      reactions: false,
      typingIndicator: true,
    },

    async start() {
      log.info({ authMethod: config.authMethod }, "transport: connecting");
      setState({ status: "connecting" });
      await client.connect();
    },

    async stop() {
      log.info("transport: stop requested");
      try {
        await client.disconnect();
      } catch (cause) {
        log.debug({ err: cause }, "transport: stop() on an already-stopped client");
      }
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

    async send(chatId, text, options?: SendOptions): Promise<SendResult> {
      if (state.status !== "connected") {
        throw toVendorError(new Error(`cannot send while transport is ${state.status}`), {
          event: "send",
          chatId,
          status: state.status,
        });
      }

      try {
        let builder = client.send(chatId).text(text);
        if (options?.mentions && options.mentions.length > 0) {
          builder = builder.mentions([...options.mentions]);
        }
        // Attaches a full quoted-message stub, never a bare key — see
        // `toQuotedMessage`'s own doc comment for why a bare key crashed every
        // quoted send before this was fixed (review, 2026-08-21). Because the
        // stub is always well-formed when `options.replyTo` is present, there
        // is no incomplete-key case left to fall back from here: unlike the
        // previous version, `resolveQuoteTarget` on the port side is now the
        // only place a quote can come back `null`, and that already means
        // "send unquoted" before this function is ever called. If `reply()`
        // still throws past this point, it is a genuine vendor-level send
        // failure — the existing `catch (cause)` below surfaces it as a
        // `VendorError` the same as any other send failure, which is the
        // correct behaviour: retrying it here could not distinguish "rejected"
        // from "sent but the response failed to parse", and a duplicate reply
        // in a group of 51 is worse than a failed one.
        if (options?.replyTo) {
          builder = builder.reply(toQuotedMessage(options.replyTo));
        }
        const key = await builder;
        return { providerMessageId: key.id ?? null };
      } catch (cause) {
        throw toVendorError(cause, { event: "send", chatId });
      }
    },

    async deleteMessage(chatId, providerMessageId) {
      if (state.status !== "connected") {
        // Thrown, unlike a refusal below: "not connected" is a transport fault
        // the caller should see, not WhatsApp declining an old unsend.
        throw toVendorError(new Error(`cannot delete while transport is ${state.status}`), {
          event: "deleteMessage",
          chatId,
          status: state.status,
        });
      }
      try {
        // `fromMe: true` is what makes the key reconstructible from a bare id at
        // all. The neighbouring `send` note explains why *replies* cannot be
        // rebuilt this way — quoting an inbound group message needs
        // `participant`, identifying which member sent it. Anya's own message
        // has no such ambiguity: she is the sender, so `remoteJid` + `fromMe` +
        // `id` fully identify it.
        await client.delete(
          { remoteJid: chatId, fromMe: true, id: providerMessageId },
          { forEveryone: true },
        );
        return true;
      } catch (cause) {
        // Reported, never thrown. The overwhelmingly likely cause is WhatsApp
        // refusing an unsend past its window, which is an ordinary outcome
        // rather than a transport fault — and the caller has a real fallback
        // (saying she could not unsend it) that a thrown error would skip.
        log.warn(
          { err: toVendorError(cause, { event: "deleteMessage", chatId }) },
          "transport: delete-for-everyone was refused — the message stays visible",
        );
        return false;
      }
    },

    async sendSticker(
      chatId,
      source,
      options?: { readonly animated?: boolean },
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw toVendorError(new Error(`cannot send while transport is ${state.status}`), {
          event: "sendSticker",
          chatId,
          status: state.status,
        });
      }
      try {
        // Verified (`node_modules/zaileys/dist/builder/builder.d.ts`):
        // `.sticker(src: MediaSource, opts?: StickerOptions)` — MediaSource
        // accepts a Buffer directly, no manual conversion needed. Also
        // verified: a WebP source (this codebase's own sticker assets,
        // agent/persona/stickers/) passes through zaileys' own Media
        // pipeline unresized — only EXIF metadata gets rewritten.
        const key = await client.send(chatId).sticker(source, options);
        return { providerMessageId: key.id ?? null };
      } catch (cause) {
        throw toVendorError(cause, { event: "sendSticker", chatId });
      }
    },

    async sendAttachment(
      chatId,
      kind,
      body,
      mimeType,
      options?: SendAttachmentOptions,
    ): Promise<SendResult> {
      if (state.status !== "connected") {
        throw toVendorError(new Error(`cannot send while transport is ${state.status}`), {
          event: "sendAttachment",
          chatId,
          status: state.status,
        });
      }
      try {
        // Verified (`node_modules/zaileys/dist/builder/builder.d.ts`):
        // `.image()`/`.video()`/`.audio()`/`.document()`/`.sticker()` all
        // accept a Buffer directly via `MediaSource`, same as `.sticker()`
        // already did above. `.document()`'s `DocumentOptions.fileName` is
        // the one truly mandatory field in that whole family — WhatsApp's
        // own document-message shape requires a name — so a capture that
        // never learned one (`InboundAttachment.fileName` is nullable)
        // falls back to a generic name rather than sending `undefined`
        // through to the vendor call.
        const builder = client.send(chatId);
        let key: Awaited<ReturnType<typeof builder.text>>;
        switch (kind) {
          case "image":
            key = await builder.image(
              body,
              options?.caption ? { caption: options.caption } : undefined,
            );
            break;
          case "video":
            key = await builder.video(
              body,
              options?.caption ? { caption: options.caption } : undefined,
            );
            break;
          case "audio":
            key = await builder.audio(body);
            break;
          case "document":
            key = await builder.document(body, {
              fileName: options?.fileName ?? "file",
              mimetype: mimeType,
              ...(options?.caption ? { caption: options.caption } : {}),
            });
            break;
          case "sticker":
            key = await builder.sticker(body);
            break;
        }
        return { providerMessageId: key.id ?? null };
      } catch (cause) {
        throw toVendorError(cause, { event: "sendAttachment", chatId, kind });
      }
    },

    async markRead(message: InboundMessage): Promise<void> {
      // Best-effort by design (see the port's own doc comment) — connection
      // state and vendor failures are both logged and swallowed, never
      // thrown, since a missing blue tick should never take an otherwise-
      // successful turn down with it.
      //
      // **Every exit here logs, and that is the point of this shape.** Until
      // 2026-08-20 all four ways this could do nothing — a null key, a
      // disconnected socket, `client.socket` being undefined, and a thrown
      // vendor error at `log.debug` — were either completely silent or
      // invisible at the default level. That combination is what let the
      // 2026-08-15 bug (`extractReadReceiptKey` validating the wrong object,
      // so the key was null for *every* real message) run unnoticed: the
      // typing indicator is a separate code path and kept working, so the
      // only symptom was an absent blue tick and there was nothing in the
      // logs to look at. A cosmetic feature still has to be diagnosable.
      if (message.readReceiptKey === null) {
        // Not proven unreachable, so `warn` rather than the `error` a
        // confirmed regression would deserve: `extractReadReceiptKey`'s own
        // doc comment lists real, non-bug reasons this returns `null` (the
        // schema failing to parse, or a genuinely absent `id`/`remoteJid`),
        // not only the 2026-08-15 normalisation bug this file's header
        // describes. A real WhatsApp message should carry both, so this
        // firing at all is still worth a look — just not an automatic
        // "the fix regressed" diagnosis.
        log.warn(
          { chatId: message.chatId, messageId: message.id },
          "transport: no read-receipt key on an inbound message — read receipts are silently off, check extractReadReceiptKey",
        );
        return;
      }
      if (state.status !== "connected") {
        log.debug(
          { chatId: message.chatId, connectionStatus: state.status },
          "transport: skipped a read receipt — not connected",
        );
        return;
      }
      const socket = client.socket;
      if (socket === undefined) {
        // `Client.socket` is genuinely `BaileysSocket | undefined`, so the
        // optional-chained call this replaced could no-op with no trace at
        // all — indistinguishable from a delivered receipt.
        log.warn(
          { chatId: message.chatId },
          "transport: no Baileys socket available — read receipt not sent",
        );
        return;
      }
      try {
        // The raw Baileys socket, not zaileys' own `client.chat.markRead(jid)`
        // — verified by reading zaileys' compiled output that `markRead`
        // calls `chatModify({ markRead: true, lastMessages })`, an own-device
        // chat-state sync, never the wire-level read-receipt the sender sees.
        // `sock.readMessages(keys)` is the real mechanism (verified against
        // Baileys' own `messages-send.d.ts` and corroborated by
        // github.com/WhiskeySockets/Baileys/issues/1406), and zaileys exposes
        // the socket directly for exactly this kind of gap.
        await socket.readMessages([
          {
            remoteJid: message.readReceiptKey.remoteJid,
            id: message.readReceiptKey.id,
            fromMe: false,
            ...(message.readReceiptKey.participant !== null
              ? { participant: message.readReceiptKey.participant }
              : {}),
          },
        ]);
        log.debug(
          { chatId: message.chatId, messageId: message.id },
          "transport: read receipt sent",
        );
      } catch (cause) {
        // `warn`, not `debug`: this is the one place that knows a receipt the
        // caller asked for did not happen, and at `debug` nobody ever saw it.
        log.warn(
          {
            err: toVendorError(cause, {
              event: "markRead",
              chatId: message.chatId,
            }),
          },
          "transport: read receipt failed — continuing without one",
        );
      }
    },

    async setTyping(chatId, presence: "composing" | "recording" | "paused"): Promise<void> {
      if (state.status !== "connected") return;
      try {
        // `client.presence`'s own `.typing()`/`.recording()` each auto-clear
        // to "paused" after the given ms (verified in zaileys' compiled
        // output: `scheduleClear` schedules exactly that) — passed here so a
        // caller that stops refreshing (a turn that hangs, a crash) doesn't
        // leave the indicator showing indefinitely; WhatsApp's own ~10s
        // expiry (github.com/WhiskeySockets/Baileys/issues/866) is the
        // backstop underneath even that. An explicit "paused" call (used once
        // a reply is about to send) clears it immediately rather than waiting
        // out either expiry — presence.typing()/recording() has no "clear
        // now" wrapper, so this one case goes through the raw socket too.
        if (presence === "paused") {
          await client.socket?.sendPresenceUpdate("paused", chatId);
          return;
        }
        if (presence === "composing") {
          await client.presence.typing(chatId, TYPING_AUTO_CLEAR_MS);
        } else {
          await client.presence.recording(chatId, TYPING_AUTO_CLEAR_MS);
        }
      } catch (cause) {
        log.debug(
          { err: toVendorError(cause, { event: "setTyping", chatId }) },
          "transport: presence update failed — continuing without one",
        );
      }
    },

    async getGroupParticipants(groupJid): Promise<readonly GroupParticipant[]> {
      try {
        const metadata = await client.group.metadata(groupJid);
        let unresolvedLidCount = 0;
        // Plan 0009 Phase 2's own open question, not a permanent product
        // need on its own: does `lidToPn`'s local mapping cache ever
        // actually resolve anything for this account, now, at this scale —
        // separate from `unresolvedLidCount` below, which only ever counted
        // failures and would stay silent even if this succeeded constantly.
        // Kept alongside that counter rather than replacing it, since a
        // resolved-count answers a different question ("is this mechanism
        // worth building on") than an unresolved-count does ("how big is
        // the remaining gap").
        let resolvedViaLidToPnCount = 0;
        const participants = await Promise.all(
          metadata.participants.map(async (p): Promise<GroupParticipant> => {
            // WhatsApp presents a participant this account hasn't directly
            // exchanged messages with (and hasn't saved as a device
            // contact) as a `@lid` pseudonym rather than their real phone
            // number — confirmed live, 2026-08-20: every one of a real
            // 51-member group's synced rows came back `@lid`, which never
            // matches `contacts.jid`'s phone-number format anywhere else in
            // this codebase. Left unresolved, every consumer of
            // `group_participants` silently degrades to "nobody is a
            // member of anything": `identity/sync.ts`'s own
            // `loadGroupMemberships`, scope/visibility's group-scoped
            // reads, and every `tools/automations/server.ts` group-
            // widening check (`postTo`/`shareWith`/`watch`) all join on the
            // phone-number JID and simply never match.
            //
            // **Fixed 2026-08-21, corrected root cause.** This used to
            // resolve `@lid` exclusively via zaileys' `lidToPn` (Baileys'
            // signal-repository LID-mapping cache), on the assumption that
            // WhatsApp simply hadn't taught this account the mapping yet.
            // A temporary diagnostic log proved that wrong: real members
            // whose `lidToPn` call returned null had their real phone
            // number sitting the whole time on the *same* participant
            // object, in Baileys' own documented `Contact.phoneNumber`
            // field ("ID in PN format") — `group.metadata()` already
            // returns it, no cache lookup required. `lidToPn` is kept only
            // as a fallback for the (so far unobserved, but not
            // structurally impossible) case where WhatsApp omits that
            // field — genuinely unresolvable participants still degrade to
            // "record the `@lid` as-is," never fabricated.
            let jid = p.id;
            if (isLidJid(p.id)) {
              if (p.phoneNumber && isJid(p.phoneNumber)) {
                jid = p.phoneNumber;
              } else {
                const resolved = await client.lidToPn(p.id);
                if (resolved) {
                  jid = resolved;
                  resolvedViaLidToPnCount += 1;
                } else {
                  // WhatsApp genuinely has no mapping yet for this account
                  // (this account has never exchanged messages with that
                  // number) — the same "record what we learned this pass,
                  // don't fabricate the rest" posture the empty-list case
                  // below already takes, rather than dropping a real member
                  // from the roster outright.
                  unresolvedLidCount += 1;
                }
              }
            }
            return {
              jid: toJid(jid),
              // Baileys carries both a computed boolean and the raw
              // string — trust the boolean when present, fall back to the
              // string for older payload shapes rather than assuming
              // either is always set.
              isAdmin: p.isAdmin === true || p.admin === "admin" || p.admin === "superadmin",
            };
          }),
        );
        if (unresolvedLidCount > 0) {
          log.warn(
            {
              groupJid,
              unresolvedLidCount,
              totalParticipants: participants.length,
            },
            "zaileys: some group participants could not be resolved from a @lid pseudonym to a real phone-number JID — recorded as-is, so they won't match anything scoped by phone JID until WhatsApp teaches this account their mapping",
          );
        }
        if (resolvedViaLidToPnCount > 0) {
          log.info(
            { groupJid, resolvedViaLidToPnCount, totalParticipants: participants.length },
            "zaileys: lidToPn's local mapping cache resolved a @lid participant that group.metadata()'s own phoneNumber field did not — plan 0009 Phase 2 measurement",
          );
        }
        return participants;
      } catch (cause) {
        throw toVendorError(cause, { event: "getGroupParticipants", groupJid });
      }
    },
  };
}
