/**
 * The orchestration function `src/index.ts` calls per triggered message.
 * Ties together everything else in `agent/`: ADR 0011 §1's one-fresh-session-
 * per-turn model, §3's capability→tool mapping, and §5's confirmation gate.
 *
 * `db`, `clock`, `log`, and `sessionFactory` are all parameters
 * (agents/conventions/typescript.md) — nothing here imports a live vendor
 * connection, so `fake/index.ts` fully substitutes for a real `claude` CLI
 * process in tests.
 */
import type { MessageInput, ProviderId, RockyEvent } from "@rocky-proxy/sdk";
import { resolveSessionTools } from "./capabilities.js";
import { checkPendingConfirmation } from "./confirmation.js";
import { assembleContext, buildTurnPrompt } from "./context.js";
import { buildPermissionHandler } from "./permissions.js";
import { buildSystemPrompt, loadPersona } from "./persona/index.js";
import type { SessionFactory } from "./rocky/index.js";
import {
  extractStickerMarker,
  buildStickerInstruction,
} from "./sticker-marker.js";
import type { AgentTurnInput, AgentTurnResult } from "./types.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import type { NotionMcpConfig } from "../tools/notion/index.js";

export interface RunTurnDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: SessionFactory;
  /** `null` before `pnpm seed:org` has run — see `context.ts`'s doc comment
   * on why the organiser-DM bypass must still work in that state. */
  readonly organizationId: string | null;
  readonly notion: NotionMcpConfig;
  readonly mainModel: string;
  /** Resolved once at boot (`rocky/index.ts`'s `resolveDefaultProvider`) —
   * `claude-cli` if this device has a usable session, else `claude` if
   * `ANTHROPIC_API_KEY` is set, never decided per turn. */
  readonly provider: ProviderId;
  readonly confirmationClassifier: {
    readonly apiKey: string;
    readonly model: string;
  };
  readonly dryRun: boolean;
}

/**
 * Consumes the event stream into a single reply. `RockyEvent.type` cases not
 * handled here (tool_call, thinking_delta, usage, ...) are deliberately
 * ignored for the reply text — they're loggable detail, not part of what
 * gets sent back to WhatsApp.
 *
 * `errorDetail` is captured here — not just `isError: true` — because a
 * backend-surfaced `ErrorEvent`/error `ResultEvent` never throws a JS
 * exception (that's what `runTurn`'s own try/catch is for); without this,
 * the only trace of *why* a turn failed was `handle-message.ts`'s generic
 * "agent: turn ended in error" log, with no `message`/`code` at all — a real
 * gap that made a failed turn undiagnosable (caught 2026-08-11, a `claude`-
 * CLI-backed turn failed in `pnpm mock:whatsapp` with nothing to debug from).
 * `??=` keeps the *first* error if more than one arrives before "done".
 */
function consumeEvent(
  event: RockyEvent,
  state: { text: string; isError: boolean; errorDetail: string | null },
): "continue" | "done" {
  switch (event.type) {
    case "text_delta":
      state.text += event.text;
      return "continue";
    case "result":
      if (event.isError) {
        state.isError = true;
        state.errorDetail ??= `result ended with subtype=${event.subtype}`;
      }
      return "done";
    case "error":
      state.isError = true;
      state.errorDetail ??= `${event.code ?? "error"}: ${event.message}`;
      return event.fatal ? "done" : "continue";
    default:
      return "continue";
  }
}

/**
 * Builds the actual `session.send()` input: a plain string when there's no
 * image (the common case, and the shape every existing test already
 * exercises), or a `MessageInput` with an inline base64 `ImageAttachment`
 * (rocky-proxy's real type, `vendor/rocky-proxy/core/src/messages.ts`) when
 * one is present. `download()` is only ever called here — after the trigger
 * gate has already decided this message is addressed to Anya — never
 * earlier, matching `InboundImage`'s own lazy-by-design doc comment.
 *
 * Verified end to end against a real image and a real `claude-cli` session
 * (2026-08-11, via this module's own `runTurn`): a real Claude call
 * correctly saw and described an inbound `image/webp` attachment with no
 * caption text, in-persona, with no error — not just inferred from
 * rocky-proxy's own comment that a backend without image support "receives
 * the text content only and emits a non-fatal error."
 */
async function buildSendInput(
  prompt: string,
  image: AgentTurnInput["image"],
): Promise<string | MessageInput> {
  if (!image) return prompt;
  const bytes = await image.download();
  return {
    text: prompt,
    attachments: [
      {
        kind: "image",
        data: bytes.toString("base64"),
        mediaType: image.mimeType,
      },
    ],
  };
}

export async function runTurn(
  deps: RunTurnDeps,
  input: AgentTurnInput,
): Promise<AgentTurnResult> {
  // Classify against any pending write-confirmation BEFORE constructing a
  // session — a PermissionRequest has no access to this chat message's
  // text, only confirmation.ts's pre-session check does (ADR 0011 §5).
  // Skipped entirely for an image-only message with no text — there is
  // nothing to classify a confirmation reply against.
  if (input.text !== null) {
    await checkPendingConfirmation(
      deps.db,
      deps.clock,
      deps.confirmationClassifier,
      { log: deps.log },
      input.senderJid,
      input.chatId,
      input.text,
    );
  }

  const { mcpServers, allowedTools } = resolveSessionTools(
    input.capabilities,
    deps.notion,
  );
  const persona = await loadPersona();
  const systemPrompt = `${buildSystemPrompt(persona, "chat")}\n\n${buildStickerInstruction()}`;
  const context = await assembleContext(
    deps.db,
    deps.organizationId,
    input.senderJid,
    input.senderName,
    input.chatId,
    input.providerMessageId,
    input.group,
  );
  const prompt = buildTurnPrompt(context, input.text ?? "");
  const sendInput = await buildSendInput(prompt, input.image);

  const onPermission = buildPermissionHandler({
    db: deps.db,
    clock: deps.clock,
    senderJid: input.senderJid,
    chatId: input.chatId,
    allowedTools: new Set(allowedTools),
    dryRun: deps.dryRun,
  });

  const session = await deps.sessionFactory.createSession(
    deps.provider,
    {
      model: deps.mainModel,
      systemPrompt,
      allowedTools: [...allowedTools],
      mcpServers,
      permissionMode: "default",
    },
    { onPermission },
  );

  const state = {
    text: "",
    isError: false,
    errorDetail: null as string | null,
  };
  try {
    session.send(sendInput);
    for await (const event of session.events) {
      if (consumeEvent(event, state) === "done") break;
    }
    if (state.isError) {
      deps.log.error(
        { senderJid: input.senderJid, errorDetail: state.errorDetail },
        "agent: turn ended with a backend-surfaced error event",
      );
    }
  } catch (cause) {
    deps.log.error(
      { err: cause, senderJid: input.senderJid },
      "agent: turn failed with an uncaught error",
    );
    state.isError = true;
  } finally {
    await session.close();
  }

  const { text, sticker } = extractStickerMarker(state.text);

  return {
    replyText: text.length > 0 ? text : null,
    sticker,
    isError: state.isError,
  };
}
