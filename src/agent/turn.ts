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
import {
  qualifyMcpTool,
  ARCHIVE_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  RECALL_TOOL_NAMES,
  ROSTER_TOOL_NAMES,
  resolveDisallowedBuiltinTools,
} from "./capabilities.js";
import { checkPendingConfirmation } from "./confirmation.js";
import { buildShellInstruction, resolveExecSandbox } from "./exec-sandbox.js";
import { checkUsageCap, usageWarningLine } from "../usage/cap.js";
import { recordUsage } from "../usage/repository.js";
import { computeTranscriptionCostUsd } from "../usage/pricing.js";
import { WHISPER_1_RATE_PER_MINUTE_USD } from "../voice/index.js";
import type { Transcriber } from "../voice/index.js";
import { updateMessageBody } from "../transport/index.js";
import { resolveGenuineReplyAuthorship } from "../transport/repository.js";
import { loadGroupMemberships, loadHeldRoleTierIds } from "../identity/index.js";
import { deriveTurnScope } from "../scope/index.js";
import {
  assembleContext,
  buildApprovedConfirmationInstruction,
  buildCurrentTimeInstruction,
  buildTurnPrompt,
} from "./context.js";
import { extractMemoriesFromTurn } from "../memory/extract.js";
import { buildPermissionHandler } from "./permissions.js";
import type { WriteAllowlistConfig } from "./write-allowlist.js";
import { classifyArchiveTool } from "../tools/archive/tool-classification.js";
import { classifyMemoryTool } from "../tools/memory/tool-classification.js";
import { classifyRecallTool } from "../tools/recall/tool-classification.js";
import { classifyRosterTool } from "../tools/roster/tool-classification.js";
import { buildSystemPrompt, loadPersona } from "./persona/index.js";
import { checkClaudePermissionMode } from "./rocky/index.js";
import type { SessionFactory } from "./rocky/index.js";
import { buildRetractInstruction, extractRetractMarker } from "./retract-marker.js";
import { extractStickerMarker, buildStickerInstruction } from "./sticker-marker.js";
import { buildBubbleInstruction, extractBubbleMarkers } from "./bubble-marker.js";
import { buildNoActionInstruction } from "./no-action-instruction.js";
import { buildReminderOfferInstruction } from "./reminder-offer-instruction.js";
import {
  buildExpressionDirective,
  capEmojiDensity,
  computeExpressionBudget,
  enforceExpressionBudget,
  loadRecentAnyaMessages,
} from "./expression-cooldown.js";
import type { AgentTurnInput, AgentTurnResult } from "./types.js";
import type { AttachmentStore } from "../attachments/types.js";
import type { Embedder } from "../embeddings/index.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import type { Clock } from "../lib/time.js";
import {
  ARCHIVE_MCP_SERVER_NAME,
  startArchiveToolServer,
  type ArchiveToolServerHandle,
} from "../tools/archive/server.js";
import {
  MEMORY_MCP_SERVER_NAME,
  startMemoryToolServer,
  type MemoryToolServerHandle,
} from "../tools/memory/server.js";
import {
  RECALL_MCP_SERVER_NAME,
  startRecallToolServer,
  type RecallToolServerHandle,
} from "../tools/recall/server.js";
import {
  ROSTER_MCP_SERVER_NAME,
  startRosterToolServer,
  type RosterToolServerHandle,
} from "../tools/roster/server.js";
import {
  ROLES_MCP_SERVER_NAME,
  ROLES_TOOL_NAMES,
  startRolesToolServer,
} from "../tools/roles/server.js";
import { classifyRolesTool } from "../tools/roles/tool-classification.js";
import {
  CONNECTIONS_MCP_SERVER_NAME,
  CONNECTIONS_TOOL_NAMES,
  startConnectionsToolServer,
} from "../tools/connections/server.js";
import { classifyConnectionsTool } from "../tools/connections/tool-classification.js";
import {
  AUTOMATIONS_MCP_SERVER_NAME,
  AUTOMATIONS_TOOL_NAMES,
  startAutomationsToolServer,
} from "../tools/automations/server.js";
import { classifyAutomationsTool } from "../tools/automations/tool-classification.js";
import type { SchedulerWaker } from "../scheduler/waker.js";
import type { PipedreamConfig } from "../tools/pipedream/index.js";
import {
  WORKSPACE_MCP_SERVER_NAME,
  WORKSPACE_TOOL_NAMES,
  startWorkspaceToolServer,
} from "../tools/workspace/server.js";
import { classifyWorkspaceTool } from "../tools/workspace/tool-classification.js";
import {
  BROWSER_MCP_SERVER_NAME,
  BROWSER_TOOL_NAMES,
  startBrowserToolServer,
} from "../tools/browser/server.js";
import { classifyBrowserTool } from "../tools/browser/tool-classification.js";
import type { BrowserContextRegistry } from "../tools/browser/context-registry.js";
import { ambientWorkspaceScope } from "../workspace/scope.js";
import { createConnectToken } from "../tools/pipedream/client.js";
import { refreshAppToolCache as refreshPipedreamAppToolCache } from "../tools/pipedream/sync.js";
import type { McpAccountSource } from "../tools/accounts/types.js";
import type { RepliedToMessage, WhatsAppTransport } from "../transport/types.js";

export interface RunTurnDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: SessionFactory;
  /** `null` before `pnpm seed:org` has run — see `context.ts`'s doc comment
   * on why the organiser-DM bypass must still work in that state. */
  readonly organizationId: string | null;
  /** `null` when Pipedream is not configured for this deployment — same
   * absent-means-disabled posture as `notion`/R2 used to have. Still needed
   * here (not folded into `mcpAccountSource` below) because
   * `tools/connections/server.ts`'s own connect/revoke/set-scope flow *is*
   * Pipedream's own connect-flow UI and stays directly Pipedream-aware on
   * purpose (plan 0005 Phase 6, PR1 — see `tools/accounts/types.ts`'s own
   * header note on why that half deliberately isn't behind the port). */
  readonly pipedream: PipedreamConfig | null;
  /** Injected rather than imported directly — same reasoning as
   * `sessionFactory`: a real network call to Pipedream's own token endpoint
   * has no place running inside a test that only wants to prove the scope
   * and permission logic. `index.ts` wires `client.ts`'s real
   * `mintAccessToken`; tests substitute a fake token generator. Used here
   * only for `tools/connections/server.ts`'s own connect flow — session-tool
   * resolution's own token minting is `mcpAccountSource`'s concern now. */
  readonly mintPipedreamToken: (config: PipedreamConfig) => Promise<string>;
  /** `null` when no third-party account source is configured for this
   * deployment (mirrors `pipedream: null` above). Plan 0005 Phase 6, PR1 —
   * `src/index.ts` (the composition root) constructs the one real adapter
   * (`tools/pipedream/account-source.ts`'s `createPipedreamAccountSource`)
   * with whatever config/token-minting it needs already closed over; this
   * file never sees a `PipedreamConfig`, a bearer token, or `NODE_ENV`. */
  readonly mcpAccountSource: McpAccountSource | null;
  /** `config.phoneDefaultCountry` — the roles tool server needs it for the
   * same reason `directory/`'s now-removed sync always did: a raw phone
   * number typed in chat has no country code of its own to infer from
   * (`lib/phone.ts`). */
  readonly defaultCountry: string;
  readonly mainModel: string;
  /** Resolved once at boot (`rocky/index.ts`'s `resolveDefaultProvider`) —
   * `claude-cli` if this device has a usable session, else `claude` if
   * `ANTHROPIC_API_KEY` is set, never decided per turn.
   *
   * **No mid-turn fallback to a second provider** (removed 2026-08-15,
   * plan 0005 Phase 8's own feature, reversed the same day it was traced as
   * a real incident's root cause): a spawned `claude-cli` subprocess
   * inherits this process's full environment (`vendor/rocky-proxy/core/src
   * /profile.ts`'s `withClaudeProfile`), including `ANTHROPIC_API_KEY` —
   * and Claude Code itself silently authenticates via that key over the
   * subscription session whenever it's present, per Anthropic's own
   * documented behavior. That meant `claude-cli` was never actually using
   * the subscription at all as long as `ANTHROPIC_API_KEY` was configured
   * for the fallback to exist, and every turn silently spent API credits
   * instead — surfacing as a confusing "credit balance too low" failure on
   * what was believed to be the subscription path. Retrying with the
   * `claude` (API-key) provider on a failure only made this worse: it
   * guaranteed a second, identical charge against the same exhausted
   * credit balance. Operator decision: never fall back to a different
   * billing path within a turn — a failure is reported once, cleanly,
   * rather than silently retried against a different account. */
  readonly provider: ProviderId;
  readonly confirmationClassifier: {
    readonly apiKey: string;
    readonly model: string;
  };
  readonly dryRun: boolean;
  /** `config.writeAllowlist` — see `write-allowlist.ts`'s own header for
   * what this can and cannot ever pre-approve (never `share`/roles/
   * connections). */
  readonly writeAllowlist: WriteAllowlistConfig;
  /** What `tools/archive/server.ts`'s `send_attachment` tool and
   * `tools/connections/server.ts`'s `connect_app` tool actually send
   * through — narrowed the same way `agent/handle-message.ts`'s own
   * transport field is. `send` was added to this Pick specifically for
   * `connect_app`: a Pipedream connect link is capability-bearing and must
   * reach the connector's own DM directly, never by way of the model's own
   * reply text (plan 0003 §5, edge case 4). `null` disables both of those
   * tools for this turn (`recall` still works) rather than
   * failing the turn. */
  readonly whatsapp: Pick<
    WhatsAppTransport,
    "sendAttachment" | "send" | "capabilities" | "setTyping"
  > | null;
  readonly attachmentStore: AttachmentStore | null;
  /** ADR 0014. `null` disables semantic recall and semantic writes together —
   * recall degrades to full-text plus trigram, which is the pre-embedding
   * behaviour, and new rows simply carry no vector. */
  readonly embedder: Embedder | null;
  /** Plan 0005 Phase 8 (voice-note transcription). `null` disables
   * transcription entirely — same "absent means degraded, not broken"
   * posture as `embedder: null` above; see `resolveVoiceNote`'s own doc
   * comment on what a `null` transcriber (or a real one that fails) means
   * for a turn carrying a voice note. */
  readonly transcriber: Transcriber | null;
  /** `config.workspace.{rootDir,quotaBytes}` — plan 0005 Phase 2. Threaded
   * through rather than read from `process.env` here, same reasoning as
   * every other config value in this interface. */
  readonly workspaceBaseDir: string;
  readonly workspaceQuotaBytes: number;
  /** `config.browser.enabled` — plan 0005 Phase 5. Off by default: unlike
   * every other absent-means-disabled flag in this codebase, "not
   * configured" here means a real Chromium binary may not even be present
   * on the host (`npx playwright install chromium`), not just a missing
   * credential — so this is checked explicitly rather than inferred from
   * some other value being blank. */
  readonly browserEnabled: boolean;
  /** One real instance, constructed once at boot (`src/index.ts`) and
   * shared across every turn — never per turn. Keeps a scope's Chromium
   * context alive *across* turns instead of relaunching it on every one;
   * see `tools/browser/context-registry.ts`'s own header for the real,
   * live-verified "the browser tab keeps closing" bug this closes
   * (2026-08-22). */
  readonly browserContextRegistry: BrowserContextRegistry;
  /** `config.model.claudeConfigDir` — `null` means no override (today's
   * behavior: inherit whatever `CLAUDE_CONFIG_DIR` the launching process
   * has). When set, passed explicitly via `SessionOptions.env` so it wins
   * over that inherited value (`vendor/rocky-proxy/core/src/profile.ts`'s
   * `withClaudeProfile` precedence) — without this, a session spawned from
   * inside an interactive coding session inherits that session's own
   * personal config (extra MCP connectors, extra skills) and gives
   * confusing, wrong self-reports about Anya's own available tools. See
   * that config field's own doc comment for the full incident this fixes,
   * and for why this stays opt-in rather than defaulted. */
  readonly claudeConfigDir: string | null;
  /** Overridable for tests only — defaults to the real
   * `checkClaudePermissionMode` (2026-08-19, see its own call site below for
   * why this is re-checked every turn, not only once at boot). The real
   * implementation reads a real settings.json off whatever Claude Code
   * identity is currently active on the host, which a unit or live test
   * cannot install, log out of, or safely assume a particular shape for —
   * same reasoning as `agent/rocky/index.ts`'s own injectable
   * `checkPermissionMode` parameter on `resolveDefaultProvider`. */
  readonly checkClaudePermissionMode?: typeof checkClaudePermissionMode | undefined;
  /** `config.whatsapp.sessionDir` — the dedicated SIM's live login, on disk.
   * Only real consumer today is `exec-sandbox.ts`'s deny list (2026-08-19):
   * `resolveExecSandbox` needs the *actual* configured path, not a
   * hardcoded default literal, or a deployment that reconfigures this away
   * from `.wa-session` would silently deny nothing real. */
  readonly whatsappSessionDir: string;
  /** `config.broker.encryptionKey` — plan 0005 Phase 4. Empty string means
   * the broker is unconfigured; `exec-sandbox.ts` treats that the same as
   * "no shell-eligible credentials exist" rather than throwing, since a
   * `use_shell` turn with no broker configured at all should still get a
   * real, enabled sandbox with nothing to mask, not a hard failure. */
  readonly brokerEncryptionKey: string;
  /** `config.chapterTimezone` — plan 0005 Phase 3's usage cap resets on a
   * calendar-month boundary in *this* zone, not UTC (reconciliation.md case
   * 14's same rule: human-facing date arithmetic belongs to the chapter's
   * own zone). */
  readonly chapterTimezone: string;
  /** `config.usage.{monthlyCapUsd,warnThresholdFraction}` — plan 0005 Phase
   * 3. `monthlyCapUsd: undefined` means uncapped, the default; nothing
   * about a turn changes when this is unset. */
  readonly usageMonthlyCapUsd: number | undefined;
  readonly usageWarnThresholdFraction: number;
  /** `config.multiBubble.enabled` — gates the `[[break]]` marker entirely:
   * when `false`, `buildBubbleInstruction()` is omitted from the system
   * prompt and `extractBubbleMarkers` is never called, so `replySegments`
   * is always `[replyText]` (or `null`), exactly today's pre-multi-bubble
   * behaviour, full stop (`agent/bubble-marker.ts`). */
  readonly multiBubbleEnabled: boolean;
  /**
   * The scheduler's dynamic precision half (`scheduler/waker.ts`,
   * 2026-08-20). `null` when no organization is configured (mirrors the
   * automations tool server's own `deps.organizationId !== null` gate just
   * below — there is nothing to wake a scheduler for without one). Passed
   * to `tools/automations/server.ts` so a freshly `create_automation`d
   * schedule can pull the scheduler's next wake-up forward immediately,
   * rather than waiting for the next coarse poll to even notice it exists.
   * One process-lifetime instance, constructed once in `index.ts` — never
   * per-turn, since a wake-up armed by one turn must survive into the next.
   */
  readonly scheduleWaker: SchedulerWaker | null;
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
 *
 * `costUsd` (plan 0005 Phase 3) reads `ResultEvent.usage.costUsd` verbatim —
 * a real, Claude-reported dollar figure (`@rocky-proxy/core`'s own `Usage`
 * type doc comment: "Claude reports this"), never computed by hand from a
 * token count. `undefined` when the backend didn't report one (Codex
 * doesn't, and a `fake/` test session has no real cost at all) — `turn.ts`
 * treats that as "nothing to record," not zero.
 */
export function consumeEvent(
  event: RockyEvent,
  state: {
    text: string;
    isError: boolean;
    errorDetail: string | null;
    costUsd?: number;
  },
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
      if (event.usage?.costUsd !== undefined) {
        state.costUsd = event.usage.costUsd;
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

/**
 * Plan 0005 Phase 8, P25 ("a 12-minute voice note arrives — cap transcription
 * length; transcribe a prefix and say so, never silently truncate"). A
 * **byte-size**, not a duration, cap — `InboundVoiceNote.sizeBytes` is the
 * only pre-download signal available (zaileys carries no duration field at
 * all, verified against its real type). ~3 MiB, sized against a conservative
 * worst-case 32kbps mono-opus estimate for WhatsApp's own voice-note
 * encoding (600s × 4,000 bytes/s ≈ 2.3 MiB), rounded up for headroom — this
 * is a policy backstop against unbounded cost/latency, not a precise
 * duration measurement, and is disclosed as approximate rather than exact.
 *
 * Deliberately **not** "transcribe a prefix" (P25's literal wording): safely
 * extracting a valid, decodable prefix from a compressed Ogg/Opus container
 * requires either a real container parse or shelling out to `ffmpeg` — a new
 * system-binary dependency this codebase does not otherwise need anywhere
 * else. A clear, honest refusal (`VOICE_NOTE_TOO_LONG_REPLY`) satisfies
 * "never silently truncate" just as fully as a labelled partial transcript
 * would (nothing is attempted, and the person is told exactly why) at zero
 * added dependency cost — a real, disclosed design tradeoff, not an
 * oversight.
 */
const MAX_VOICE_NOTE_BYTES = 3 * 1024 * 1024;

const VOICE_NOTE_TOO_LONG_REPLY =
  "That voice note's a bit long for me to transcribe right now — could you send a shorter one, or just type it out?";

const VOICE_NOTE_TRANSCRIPTION_FAILED_REPLY =
  "I couldn't quite transcribe that voice note just now — could you try sending it again, or type it out instead?";

type VoiceNoteOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "too_long" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "transcribed";
      readonly text: string;
      readonly durationSeconds: number;
    };

/**
 * Lazy, same "only after the trigger gate already decided to run a turn"
 * timing `buildSendInput`'s `image.download()` follows — `runTurn` is only
 * ever reached once `handle-message.ts`'s trigger gate has already said yes,
 * so a voice note nobody addressed her about is never downloaded or billed,
 * exactly like an untriggered image is never described.
 *
 * `"failed"` covers both "no transcriber configured" (`deps.transcriber ===
 * null`, e.g. no `OPENAI_API_KEY`) and a real provider failure — both
 * degrade to the same honest, deterministic reply rather than distinguishing
 * "not configured" from "broke just now" for the person on the other end,
 * who cannot act on that difference either way.
 */
async function resolveVoiceNote(
  log: Logger,
  transcriber: Transcriber | null,
  voiceNote: AgentTurnInput["voiceNote"],
): Promise<VoiceNoteOutcome> {
  if (!voiceNote) return { kind: "none" };
  if (!transcriber) {
    log.debug("voice: no transcriber configured — declining to transcribe");
    return { kind: "failed" };
  }
  if (voiceNote.sizeBytes !== null && voiceNote.sizeBytes > MAX_VOICE_NOTE_BYTES) {
    log.info(
      { sizeBytes: voiceNote.sizeBytes, maxBytes: MAX_VOICE_NOTE_BYTES },
      "voice: declined to transcribe — voice note exceeded the length cap",
    );
    return { kind: "too_long" };
  }
  const bytes = await voiceNote.download();
  const result = await transcriber.transcribe(bytes, voiceNote.mimeType);
  if (!result) {
    log.warn("voice: transcription call returned no result");
    return { kind: "failed" };
  }
  log.debug({ durationSeconds: result.durationSeconds }, "voice: transcription succeeded");
  return {
    kind: "transcribed",
    text: result.text,
    durationSeconds: result.durationSeconds,
  };
}

export async function runTurn(deps: RunTurnDeps, input: AgentTurnInput): Promise<AgentTurnResult> {
  // Plan 0005 Phase 8 (voice-note transcription) — resolved first, before
  // even the confirmation check below, because "yes go ahead" said as a
  // voice note must be classifiable exactly like the typed version, and
  // every later reference to "the text of this turn" (the confirmation
  // classifier, recall's embedding, the prompt itself, memory extraction)
  // needs the same single resolved value. `effectiveText` is what every one
  // of those now reads — never `input.text` directly — so a voice note is
  // indistinguishable from typed text everywhere downstream, matching plan
  // 0001 §4.2's already-settled reasoning that a transcript gets no special
  // treatment beyond what typed text already gets.
  // Never attempted for a redelivered duplicate or a failed-to-record
  // message (`input.sourceMessageId === null`) — transcription is a real,
  // billed OpenAI call, and a WhatsApp redelivery after a reconnect
  // (`transport/repository.ts`'s own `onConflictDoNothing` doc comment
  // names this as a real, anticipated event) would otherwise re-transcribe
  // — and re-bill — the exact same audio a second time. Matches the same
  // `sourceMessageId !== null` guard `extractMemoriesFromTurn`'s block
  // below already applies, for the same underlying reason: nothing to do
  // against a message this codebase can't durably tie a side effect to.
  const voiceNoteOutcome =
    input.sourceMessageId !== null
      ? await resolveVoiceNote(deps.log, deps.transcriber, input.voiceNote)
      : ({ kind: "none" } as const);
  if (voiceNoteOutcome.kind === "too_long") {
    return {
      replyText: VOICE_NOTE_TOO_LONG_REPLY,
      replySegments: [VOICE_NOTE_TOO_LONG_REPLY],
      sticker: null,
      retract: false,
      isError: false,
    };
  }
  if (voiceNoteOutcome.kind === "failed") {
    return {
      replyText: VOICE_NOTE_TRANSCRIPTION_FAILED_REPLY,
      replySegments: [VOICE_NOTE_TRANSCRIPTION_FAILED_REPLY],
      sticker: null,
      retract: false,
      isError: false,
    };
  }
  const effectiveText =
    voiceNoteOutcome.kind === "transcribed" ? voiceNoteOutcome.text : input.text;
  if (voiceNoteOutcome.kind === "transcribed") {
    // Best-effort, same posture as every other archival/ledger write in this
    // file: a failure here must never fail a turn that otherwise succeeds.
    if (input.sourceMessageId !== null) {
      await updateMessageBody(deps.db, input.sourceMessageId, voiceNoteOutcome.text).catch(
        (err: unknown) => {
          deps.log.error(
            { err, senderJid: input.senderJid },
            "voice: failed to persist the transcript back onto the archived message row",
          );
        },
      );
    }
    if (deps.organizationId !== null) {
      await recordUsage(deps.db, {
        organizationId: deps.organizationId,
        kind: "transcription",
        model: "whisper-1",
        costUsd: computeTranscriptionCostUsd(
          voiceNoteOutcome.durationSeconds,
          WHISPER_1_RATE_PER_MINUTE_USD,
        ),
      }).catch((err: unknown) => {
        deps.log.error(
          { err, senderJid: input.senderJid },
          "agent: failed to record this voice note's transcription cost — the reply is unaffected",
        );
      });
    }
  }

  // Classify against any pending write-confirmation BEFORE constructing a
  // session — a PermissionRequest has no access to this chat message's
  // text, only confirmation.ts's pre-session check does (ADR 0011 §5).
  // Skipped entirely for an image-only message with no text — there is
  // nothing to classify a confirmation reply against.
  const confirmationCheck =
    effectiveText !== null
      ? await checkPendingConfirmation(
          deps.db,
          deps.clock,
          deps.confirmationClassifier,
          { log: deps.log },
          input.senderJid,
          input.chatId,
          effectiveText,
        )
      : null;

  // Derived here, not passed in from the transport: the scope of a turn is a
  // property of the chat it arrived in (`scope/derive.ts`), and memberships
  // are read fresh every turn rather than cached, so leaving a group takes
  // effect on the next message rather than whenever a cache expires
  // (plan 0001, S6). `configuredGroupJids` is only used to mark discovery
  // mode — an unconfigured group still gets its own distinct scope.
  const turnScope = deriveTurnScope({
    chatId: input.chatId,
    isGroup: input.isGroup,
    configuredGroupJids: input.group ? new Set([input.group.jid]) : new Set(),
  });
  const groupJids = await loadGroupMemberships(deps.db, input.senderJid);
  // Loaded once and handed to both recall and archive search. Empty without an
  // organization, which is correct rather than a degradation: no org means no
  // `role_grants` rows exist to hold, so no role-subject grant can match.
  const roleTierIds =
    deps.organizationId === null
      ? new Set<string>()
      : await loadHeldRoleTierIds(deps.db, deps.organizationId, input.senderJid, deps.log);

  // Re-checked here, every turn, not only once at boot
  // (`agent/rocky/index.ts`'s `resolveDefaultProvider`) — added 2026-08-19,
  // adversarial review of that boot-time check's own commit, closing the
  // TOCTOU it disclosed but left open: when `ANYA_CLAUDE_CONFIG_DIR` is
  // unset, the effective Claude Code identity resolves live from
  // `CLAUDE_CONFIG_DIR`/claude-profiles state (`resolveClaudeConfigDir`),
  // which can change mid-process — a profile switch, a later
  // `/auto-mode-setup` run — with nothing to catch it before this existed.
  // Cheap enough to redo every turn specifically because, unlike
  // `isClaudeCliUsable`'s real `claude auth status` subprocess spawn this
  // mirrors nothing of, `checkClaudePermissionMode` is a synchronous local
  // file read. Skipped entirely for the direct `"claude"` provider, which
  // this whole mechanism (Claude Code's own account-level "auto mode") does
  // not apply to — verified directly: the Agent SDK path calls its
  // registered `canUseTool` in-process, with no separate CLI subprocess
  // whose ambient settings.json could interfere.
  //
  // Fails CLOSED on an unexpected error — the deliberate opposite of the
  // usage-cap check just below. A metering hiccup silencing Anya over a
  // false positive is an acceptable cost (CB4); a config-read hiccup
  // silently reopening the exact confirmation-gate bypass this check exists
  // to close is not.
  if (deps.provider === "claude-cli") {
    let permissionCheck: ReturnType<typeof checkClaudePermissionMode>;
    try {
      permissionCheck = (deps.checkClaudePermissionMode ?? checkClaudePermissionMode)(
        deps.claudeConfigDir,
      );
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: per-turn permission-mode re-check threw — failing this turn closed rather than risking a silent confirmation-gate bypass",
      );
      return {
        replyText:
          "Anya can't reply right now — something on her end needs an operator's attention.",
        replySegments: null,
        sticker: null,
        retract: false,
        isError: true,
      };
    }
    if (permissionCheck.unsafe) {
      deps.log.error(
        {
          senderJid: input.senderJid,
          effectiveDir: permissionCheck.effectiveDir,
          reason: permissionCheck.reason,
        },
        "agent: refusing this turn — the claude-cli identity's permission mode became unsafe after boot",
      );
      return {
        replyText:
          "Anya can't reply right now — something on her end needs an operator's attention.",
        replySegments: null,
        sticker: null,
        retract: false,
        isError: true,
      };
    }
  }

  // Plan 0005 Phase 3 — checked before any of the expensive work below
  // (persona load, MCP server construction, the main model call itself)
  // ever starts. `null` organizationId (no `pnpm seed:org` run yet) skips
  // this entirely — there is no org-wide pool to check against yet. A
  // blocked turn still gets a real, deterministic reply (never silence),
  // and never starts a session at all, so it costs nothing beyond this
  // one cheap read.
  //
  // Fails open, deliberately (CB4): a DB blip in *this* read must not
  // silence all of Anya over a metering hiccup — the read-only-vs-primitive
  // asymmetry CB4 describes collapses to "fail open" here specifically,
  // since this check itself is the only thing that could fail, and it gates
  // every turn uniformly rather than distinguishing tool tiers the way a
  // mid-turn tool-level cap would.
  if (deps.organizationId !== null) {
    const usageCap = await checkUsageCap(
      deps.db,
      deps.organizationId,
      deps.clock(),
      deps.chapterTimezone,
      deps.usageMonthlyCapUsd,
      deps.usageWarnThresholdFraction,
    ).catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: usage cap check failed — failing open rather than blocking on a metering outage",
      );
      return null;
    });
    if (usageCap?.blocked) {
      deps.log.warn(
        {
          senderJid: input.senderJid,
          spentUsd: usageCap.spentUsd,
          capUsd: usageCap.capUsd,
        },
        "agent: turn blocked — organization is over its monthly usage cap",
      );
      const warningLine = usageWarningLine(usageCap);
      return {
        replyText: warningLine,
        replySegments: warningLine !== null ? [warningLine] : null,
        sticker: null,
        retract: false,
        isError: false,
      };
    }
  }

  // Resolved fresh per turn, same reasoning as `groupJids`/`roleTierIds`
  // above: a revoked connection or a newly widened scope must take effect on
  // the very next message, not whenever some other cache expires. Plan 0005
  // Phase 6, PR1: this used to be a connection-loading block plus a call
  // into `resolvePipedreamSessionTools` living right here in `turn.ts` — now
  // it's one call through the vendor-agnostic `McpAccountSource` port, with
  // the loading, token-minting, classification, and scope resolution all
  // living behind it in `tools/pipedream/account-source.ts`. The port itself
  // already degrades to an empty `SessionToolConfig` on any failure to reach
  // the underlying vendor (plan 0003 §5, edge case 13 — a third-party outage
  // must not take down memory recall and the reply itself).
  const { mcpServers, permittedTools, preApprovedTools } =
    deps.mcpAccountSource !== null && deps.organizationId !== null
      ? await deps.mcpAccountSource.resolveSessionTools(
          deps.db,
          deps.organizationId,
          {
            jid: input.senderJid,
            isOrganiser: input.capabilities.has("organiser_scope"),
            groupJids,
            roleTierIds,
          },
          turnScope,
        )
      : { mcpServers: {}, permittedTools: [], preApprovedTools: [] };

  // Started fresh for this turn, closed over `input.senderJid` specifically
  // — see `tools/memory/server.ts`'s doc comment on why this can never be a
  // shared, long-lived server. Runs on every turn, in every chat — cheap by
  // design (an in-process HTTP listener, not a subprocess).
  //
  // Wrapped in try/catch, not left to propagate — a real gap this session
  // hit directly: with no guard here, a transient failure to bind the
  // ephemeral port (or connect the MCP transport) threw out of `runTurn`
  // entirely, before the `try`/`finally` below that protects the actual
  // reply — silently dropping the whole turn (no reply, no sticker, no
  // permission exchange logged) instead of degrading to "this turn just
  // doesn't have memory tools," which is what should happen instead. Every
  // other optional step in this file (extraction, server close) already
  // follows this same log-and-continue posture; this one didn't, and it
  // should have from the start.
  //
  // Never capability-gated. Self-inspection is a right rather than a
  // capability — memory.md's own words, "if a person cannot inspect their
  // own record, the record should not exist" — and this was tried once, via
  // a since-removed `ask_own_memory` key, with a result nobody intended:
  // `resolveCapabilities` only counts org-wide grants unless a domain is in
  // play, so a Web3 domain lead standing in the org-wide group held no
  // `ask_own_memory` there and Anya truthfully told him she had no lookup
  // tool at all. A person's access to their own record cannot depend on
  // which room they are standing in — which is also exactly why
  // `ask_own_memory` was one of the six keys ADR 0019 removed outright
  // (2026-08-18) rather than kept dormant in the catalog: it never actually
  // gated this server (unconditional since the bug above was found), so
  // keeping the key around any longer would have described a permission
  // that hadn't existed for days.
  //
  // Safe by construction rather than by permission: `callerJid` is closed over,
  // so `forget` can only ever reach the caller's own rows; the room filter
  // decides what may be read out here; and `share` of someone else's row
  // still needs `memory_promote`, passed separately below.
  let memoryServer: MemoryToolServerHandle | null = null;
  try {
    memoryServer = await startMemoryToolServer({
      db: deps.db,
      callerJid: input.senderJid,
      asker: {
        jid: input.senderJid,
        isOrganiser: input.capabilities.has("organiser_scope"),
        groupJids,
        roleTierIds,
      },
      organizationId: deps.organizationId,
      turn: turnScope,
      log: deps.log,
      // `memory_promote` is the catalog key for "may widen a memory's
      // audience" — plan 0001 §4.1b calls the same thing `share_scope`, and
      // Phase 3's own exit criteria say `memory_promote` *is* the grant
      // mechanism, so this reuses that key rather than minting a second one
      // for one concept.
      hasShareCapability: input.capabilities.has("memory_promote"),
    });
  } catch (err: unknown) {
    deps.log.error(
      { err, senderJid: input.senderJid },
      "agent: failed to start the per-turn memory tool server — continuing without it",
    );
  }

  // Same fresh-per-turn reasoning as the memory server, for the same
  // safety-critical reason: `archive/repository.ts`'s DM visibility
  // depends on the real asker's identity, closed over here rather than
  // ever accepted as a tool input. The turn's scope is closed over for the
  // same reason: neither "who is asking" nor "which room is this" may be
  // something a tool argument can assert.
  // Same try/catch posture as the memory server above, for the same reason.
  let archiveServer: ArchiveToolServerHandle | null = null;
  if (input.capabilities.has("ask_chat_history")) {
    try {
      archiveServer = await startArchiveToolServer({
        db: deps.db,
        asker: { askerJid: input.senderJid, groupJids, roleTierIds },
        turn: turnScope,
        currentChatId: input.chatId,
        whatsapp: deps.whatsapp,
        attachmentStore: deps.attachmentStore,
        log: deps.log,
      });
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to start the per-turn archive tool server — continuing without it",
      );
    }
  }

  // `recall` — one consolidated retrieval tool replacing `whatdoyouknow`/
  // `who_is`/`search_chat_history` (2026-08-21, see `tools/recall/server.ts`'s
  // own header for the real incident and the research behind consolidating
  // rather than adding a fourth narrow tool). Mounted unconditionally, same
  // "self-inspection is a right" posture the old `whatdoyouknow` had — its
  // chat-history fan-out is what stays gated on `ask_chat_history`, checked
  // internally rather than by omitting the whole tool.
  let recallServer: RecallToolServerHandle | null = null;
  try {
    recallServer = await startRecallToolServer({
      db: deps.db,
      callerJid: input.senderJid,
      asker: {
        jid: input.senderJid,
        isOrganiser: input.capabilities.has("organiser_scope"),
        groupJids,
        roleTierIds,
      },
      organizationId: deps.organizationId,
      turn: turnScope,
      hasRapportCapability: input.capabilities.has("ask_rapport_memory"),
      hasChatHistoryCapability: input.capabilities.has("ask_chat_history"),
      workspaceBaseDir: deps.workspaceBaseDir,
      workspaceQuotaBytes: deps.workspaceQuotaBytes,
      embedder: deps.embedder,
      log: deps.log,
    });
  } catch (err: unknown) {
    deps.log.error(
      { err, senderJid: input.senderJid },
      "agent: failed to start the per-turn recall tool server — continuing without it",
    );
  }

  // `roster` — structured group/role questions, universal for the same
  // reason `recall`'s `about` mode is (a WhatsApp group's own member list is
  // already visible to any member through WhatsApp's native UI; a role
  // tier's holders are a leadership-structure fact, not a secret this tool
  // would newly expose). See `tools/roster/server.ts`'s own header.
  let rosterServer: RosterToolServerHandle | null = null;
  try {
    rosterServer = await startRosterToolServer({
      db: deps.db,
      organizationId: deps.organizationId,
      log: deps.log,
    });
  } catch (err: unknown) {
    deps.log.error(
      { err, senderJid: input.senderJid },
      "agent: failed to start the per-turn roster tool server — continuing without it",
    );
  }

  // Gated on `manage_roles` at layer 1 (server omission) — someone with no
  // role-management authority at all never even sees these tools exist,
  // which is stronger than layer 3 alone and matches how every other
  // capability-gated server here behaves.
  let rolesServer: Awaited<ReturnType<typeof startRolesToolServer>> | null = null;
  if (input.capabilities.has("manage_roles") && deps.organizationId !== null) {
    try {
      rolesServer = await startRolesToolServer({
        db: deps.db,
        callerJid: input.senderJid,
        organizationId: deps.organizationId,
        defaultCountry: deps.defaultCountry,
        log: deps.log,
        callerIsCreator: input.isCreator,
      });
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to start the per-turn roles tool server — continuing without it",
      );
    }
  }

  // Mounted for everyone, no capability gate — plan 0003 §3's answered open
  // question: "anyone may connect an account for their own use." The gate
  // that matters is not "may you connect" but "what scope may this
  // connection serve," which `set_connection_scope`'s own authority check
  // enforces. Needs both Pipedream itself configured (to mint a connect
  // token at all) and a resolved organization (`pipedream_connections.
  // organization_id` is NOT NULL) — absent either, this degrades to "the
  // tool doesn't exist this turn," the same posture the Pipedream session
  // tools above already take.
  let connectionsServer: Awaited<ReturnType<typeof startConnectionsToolServer>> | null = null;
  if (deps.pipedream !== null && deps.organizationId !== null) {
    try {
      connectionsServer = await startConnectionsToolServer({
        db: deps.db,
        callerJid: input.senderJid,
        organizationId: deps.organizationId,
        groupJids,
        pipedream: deps.pipedream,
        mintPipedreamToken: deps.mintPipedreamToken,
        createConnectToken,
        whatsapp: deps.whatsapp,
        log: deps.log,
        refreshAppToolCache: (db, config, appSlug, log) =>
          refreshPipedreamAppToolCache(db, deps.clock, config, appSlug, log),
      });
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to start the per-turn connections tool server — continuing without it",
      );
    }
  }

  // Mounted for everyone, no capability gate — plan 0004's own model:
  // setting up a standing automation needs no special privilege beyond
  // whatever the automation's own firing will later be bounded by (its
  // owner's real, freshly-resolved capabilities at firing time, never
  // elevated). The one real gate is `create_automation`'s own write
  // classification — the single confirmation this whole feature has.
  let automationsServer: Awaited<ReturnType<typeof startAutomationsToolServer>> | null = null;
  if (deps.organizationId !== null) {
    try {
      automationsServer = await startAutomationsToolServer({
        db: deps.db,
        callerJid: input.senderJid,
        organizationId: deps.organizationId,
        groupJids,
        log: deps.log,
        scheduleWaker: deps.scheduleWaker,
      });
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to start the per-turn automations tool server — continuing without it",
      );
    }
  }

  // Mounted for everyone, no capability gate — plan 0005 Phase 2's own
  // model, matching `tools/connections/server.ts`'s "anyone may use this
  // for their own scope" posture: a workspace is a general productivity
  // primitive, not something a specific tier unlocks. What varies per
  // person is *which* scope's workspace they can reach, enforced inside the
  // server itself (`canAccessWorkspace`, checked per call, per target
  // scope), not whether the tool exists at all.
  let workspaceServer: Awaited<ReturnType<typeof startWorkspaceToolServer>> | null = null;
  try {
    workspaceServer = await startWorkspaceToolServer({
      db: deps.db,
      callerJid: input.senderJid,
      asker: {
        jid: input.senderJid,
        isOrganiser: input.capabilities.has("organiser_scope"),
        groupJids,
        roleTierIds,
      },
      organizationId: deps.organizationId,
      turn: turnScope,
      workspaceBaseDir: deps.workspaceBaseDir,
      workspaceQuotaBytes: deps.workspaceQuotaBytes,
      log: deps.log,
    });
  } catch (err: unknown) {
    deps.log.error(
      { err, senderJid: input.senderJid },
      "agent: failed to start the per-turn workspace tool server — continuing without it",
    );
  }

  // Off entirely unless `config.browser.enabled` — see `RunTurnDeps.
  // browserEnabled`'s own doc comment on why this can't be inferred the
  // way every other absent-means-disabled feature here is. `null` return
  // from `startBrowserToolServer` (rather than a thrown error) means this
  // asker cannot reach this turn's ambient workspace at all
  // (`canAccessWorkspace`) — same "the tool just doesn't exist this turn"
  // posture as the archive server's capability gate above.
  let browserServer: Awaited<ReturnType<typeof startBrowserToolServer>> | null = null;
  if (deps.browserEnabled) {
    try {
      browserServer = await startBrowserToolServer({
        db: deps.db,
        callerJid: input.senderJid,
        asker: {
          jid: input.senderJid,
          isOrganiser: input.capabilities.has("organiser_scope"),
          groupJids,
          roleTierIds,
        },
        turn: turnScope,
        workspaceBaseDir: deps.workspaceBaseDir,
        workspaceQuotaBytes: deps.workspaceQuotaBytes,
        log: deps.log,
        contextRegistry: deps.browserContextRegistry,
      });
    } catch (err: unknown) {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to start the per-turn browser tool server — continuing without it",
      );
    }
  }

  const fullMcpServers = {
    ...mcpServers,
    ...(memoryServer
      ? {
          [MEMORY_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: memoryServer.url,
          },
        }
      : {}),
    ...(archiveServer
      ? {
          [ARCHIVE_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: archiveServer.url,
          },
        }
      : {}),
    ...(recallServer
      ? {
          [RECALL_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: recallServer.url,
          },
        }
      : {}),
    ...(rosterServer
      ? {
          [ROSTER_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: rosterServer.url,
          },
        }
      : {}),
    ...(rolesServer
      ? {
          [ROLES_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: rolesServer.url,
          },
        }
      : {}),
    ...(connectionsServer
      ? {
          [CONNECTIONS_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: connectionsServer.url,
          },
        }
      : {}),
    ...(automationsServer
      ? {
          [AUTOMATIONS_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: automationsServer.url,
          },
        }
      : {}),
    ...(workspaceServer
      ? {
          [WORKSPACE_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: workspaceServer.url,
          },
        }
      : {}),
    ...(browserServer
      ? {
          [BROWSER_MCP_SERVER_NAME]: {
            type: "http" as const,
            url: browserServer.url,
          },
        }
      : {}),
  };
  // This turn's ambient browser scope, computed once regardless of whether
  // the server actually mounted — `classifyBrowserTool` and the permission
  // handler below both need the same value, and deriving it twice would
  // risk the two drifting (e.g. one reading `turnScope` before a later
  // reassignment this file doesn't have yet, but might).
  const browserAmbientScope = browserServer ? ambientWorkspaceScope(turnScope) : null;
  // Unconditional, unlike `browserAmbientScope` above — the workspace server
  // mounts independently of the browser feature, and `write-allowlist.ts`'s
  // `write_file` rule needs to know this turn's ambient scope regardless of
  // whether a browser tool server happens to exist this turn (added
  // 2026-08-22, adversarial review — see that file's own header for the gap
  // this closes).
  const workspaceAmbientScope = ambientWorkspaceScope(turnScope);
  // Plan 0005 Phase 4 — `Bash` is re-enabled (removed from `disallowedTools`)
  // only for a turn holding `use_shell`, and only ever with a real,
  // enabled sandbox attached; see `exec-sandbox.ts`'s own header for why
  // this can't be scoped any narrower than the whole session the way an
  // MCP-backed primitive's per-call classifier can.
  const hasShellCapability = input.capabilities.has("use_shell");
  const execSandbox = hasShellCapability
    ? await resolveExecSandbox(
        deps.log,
        deps.db,
        deps.brokerEncryptionKey,
        ambientWorkspaceScope(turnScope),
        {
          workspaceBaseDir: deps.workspaceBaseDir,
          whatsappSessionDir: deps.whatsappSessionDir,
          claudeConfigDir: deps.claudeConfigDir,
        },
      )
    : null;
  // One consolidated line for "why doesn't Anya have tool X this turn" —
  // the real, per-turn tool surface, not the persona's own generic prose
  // about what she can do (see `buildCapabilitySummaryBlock`'s own history
  // in AGENTS.md for the gap this closes on the logging side).
  deps.log.debug(
    {
      senderJid: input.senderJid,
      memoryServer: memoryServer !== null,
      archiveServer: archiveServer !== null,
      recallServer: recallServer !== null,
      rosterServer: rosterServer !== null,
      rolesServer: rolesServer !== null,
      connectionsServer: connectionsServer !== null,
      automationsServer: automationsServer !== null,
      workspaceServer: workspaceServer !== null,
      browserServer: browserServer !== null,
      pipedreamServerCount: Object.keys(mcpServers).length,
      hasShellCapability,
      execSandboxAttached: execSandbox !== null,
    },
    "agent: resolved this turn's tool surface",
  );
  // Two lists, and the difference between them is load-bearing (see
  // `SessionToolConfig.preApprovedTools`). `permitted` is what layer 2 permits
  // at all and what `permissions.ts` re-checks; `preApproved` is what the SDK is
  // told it may run without asking, and a write must never appear there or the
  // confirmation gate is silently skipped.
  //
  // Derived from each server's own classifier rather than a hand-kept list, so
  // adding a write tool cannot accidentally pre-approve it: a new name defaults
  // to "write" in both classifiers, which fails closed.
  const memoryTools = memoryServer
    ? MEMORY_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(MEMORY_MCP_SERVER_NAME, name),
        classification: classifyMemoryTool(name),
      }))
    : [];
  const archiveTools = archiveServer
    ? ARCHIVE_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(ARCHIVE_MCP_SERVER_NAME, name),
        classification: classifyArchiveTool(name),
      }))
    : [];
  const recallTools = recallServer
    ? RECALL_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(RECALL_MCP_SERVER_NAME, name),
        classification: classifyRecallTool(name),
      }))
    : [];
  const rosterTools = rosterServer
    ? ROSTER_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(ROSTER_MCP_SERVER_NAME, name),
        classification: classifyRosterTool(name),
      }))
    : [];
  const rolesTools = rolesServer
    ? ROLES_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(ROLES_MCP_SERVER_NAME, name),
        classification: classifyRolesTool(name),
      }))
    : [];
  const connectionsTools = connectionsServer
    ? CONNECTIONS_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(CONNECTIONS_MCP_SERVER_NAME, name),
        classification: classifyConnectionsTool(name),
      }))
    : [];
  const automationsTools = automationsServer
    ? AUTOMATIONS_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(AUTOMATIONS_MCP_SERVER_NAME, name),
        classification: classifyAutomationsTool(name),
      }))
    : [];
  const workspaceTools = workspaceServer
    ? WORKSPACE_TOOL_NAMES.map((name) => ({
        qualified: qualifyMcpTool(WORKSPACE_MCP_SERVER_NAME, name),
        classification: classifyWorkspaceTool(name),
      }))
    : [];
  const browserTools =
    browserServer && browserAmbientScope
      ? BROWSER_TOOL_NAMES.map((name) => ({
          qualified: qualifyMcpTool(BROWSER_MCP_SERVER_NAME, name),
          classification: classifyBrowserTool(name, browserAmbientScope),
        }))
      : [];
  const selfHostedTools = [
    ...memoryTools,
    ...archiveTools,
    ...recallTools,
    ...rosterTools,
    ...rolesTools,
    ...connectionsTools,
    ...automationsTools,
    ...workspaceTools,
    ...browserTools,
  ];
  // Not one of `selfHostedTools` above — `Bash` is Claude Code's own native
  // tool (no `qualifyMcpTool` prefix, no server URL), so it's added to
  // `fullPermittedTools` directly rather than through that MCP-server list.
  // Never pre-approved: `permissions.ts` classifies it unconditionally
  // `"write"`, and a write must never appear in `preApprovedTools` or the
  // confirmation gate is silently skipped (same rule every other write
  // tool here already follows).
  const bashTools = hasShellCapability ? (["Bash"] as const) : [];

  const fullPermittedTools = [
    ...permittedTools,
    ...selfHostedTools.map((t) => t.qualified),
    ...bashTools,
  ];
  const fullPreApprovedTools = [
    ...preApprovedTools,
    // `immediate` joins the reads: it is deliberately ungated, so making the CLI
    // ask about it would only add a round trip to an action whose whole point is
    // not waiting.
    ...selfHostedTools
      .filter((t) => t.classification === "read" || t.classification === "immediate")
      .map((t) => t.qualified),
  ];

  const persona = await loadPersona();
  // Computed before the model ever sees the prompt — a deterministic budget
  // per expression category (sticker/catchphrase/telepathy-gag), never a
  // shared cooldown, matching the fact that a group chat's real usage of
  // each has no reason to move together. `enforceExpressionBudget` below is
  // the actual guarantee; this directive is a courtesy so the model's own
  // reasoning stays coherent about what's available (see
  // `expression-cooldown.ts`'s doc comment).
  const recentAnyaMessages = await loadRecentAnyaMessages(deps.db, input.chatId);
  const expressionBudget = computeExpressionBudget(recentAnyaMessages);
  const systemPrompt = [
    buildSystemPrompt(persona, "chat"),
    buildCurrentTimeInstruction(deps.clock(), deps.chapterTimezone),
    buildStickerInstruction(),
    buildExpressionDirective(expressionBudget),
    buildRetractInstruction(),
    // Always included, unconditionally — core rule 1 reinforcement, not a
    // capability-gated or opt-in feature like the ones below it. See
    // `no-action-instruction.ts`'s own doc comment for the real production
    // messages that motivated this.
    buildNoActionInstruction(),
    ...(deps.multiBubbleEnabled ? [buildBubbleInstruction()] : []),
    // Only for a turn that actually holds `use_shell`. Without this the
    // model reliably refuses to call `Bash` at all despite it being present
    // and permitted — measured 0/6 without, 4/4 with; see
    // `buildShellInstruction`'s own doc comment for the full measurement and
    // for why the generic capability-summary line is not sufficient alone.
    ...(hasShellCapability ? [buildShellInstruction()] : []),
    // Only when the automations tool server actually mounted this turn — no
    // point telling the model to offer something it can't follow through on.
    ...(automationsServer !== null ? [buildReminderOfferInstruction()] : []),
    ...(confirmationCheck?.classification === "approved"
      ? [
          buildApprovedConfirmationInstruction(
            confirmationCheck.toolName,
            confirmationCheck.inputSnapshot,
          ),
        ]
      : []),
  ].join("\n\n");
  const context = await assembleContext(
    deps.db,
    deps.organizationId,
    input.senderJid,
    input.senderName,
    input.chatId,
    input.providerMessageId,
    input.group,
    input.capabilities,
    effectiveText ?? "",
    turnScope,
    groupJids,
    roleTierIds,
    // Embedded here, once, and handed down: assembleContext must not make
    // network calls of its own, and recall needs the query vector rather than
    // the text (ADR 0014). `null` on any failure, which recall treats as
    // "keyword signals only".
    effectiveText ? await (deps.embedder?.embed(effectiveText) ?? null) : null,
    // Same cheap-model credentials the other classifiers use. Reranking only
    // fires when recall returned similarity-only rows, so most turns pay
    // nothing for it.
    {
      apiKey: deps.confirmationClassifier.apiKey,
      model: deps.confirmationClassifier.model,
      log: deps.log,
    },
    deps.clock(),
    deps.log,
  );
  // Resolved here, not inside buildTurnPrompt, which stays synchronous and pure
  // so it is testable without a transport. A throwing accessor must not lose the
  // turn: the quote is context, and dropping the whole reply because its context
  // could not be fetched is strictly worse than answering without it.
  let repliedTo: RepliedToMessage | null = null;
  if (input.repliedTo !== null) {
    try {
      const resolved = await input.repliedTo();
      // Plan 0007 scenario 19: `resolved.isFromMe` is the resolving
      // transport's own unverified claim, and this is the *render* path the
      // plan flagged as the actual risk — `buildTurnPrompt`/
      // `buildRepliedToLine` states "one of Anya's own earlier messages" as
      // fact to the model, regardless of which trigger rule fired. A quote
      // that merely claims to be from someone else carries no such
      // authority claim and is passed through as-is (its text is already
      // rendered through `quoted()`'s untrusted-data escaping); a claimed
      // self-quote is verified against `messages` first, exactly like
      // `agent/triggers.ts`'s `createReplyToAnyaRule` — an unconfirmed claim
      // degrades to "someone else's message," never to trusting the wire.
      repliedTo =
        resolved === null || !resolved.isFromMe
          ? resolved
          : await (async () => {
              const genuine =
                resolved.quoteKey === null
                  ? null
                  : await resolveGenuineReplyAuthorship(deps.db, input.chatId, resolved.quoteKey);
              return genuine !== null && genuine.isFromMe
                ? { isFromMe: true, text: genuine.text, quoteKey: resolved.quoteKey }
                : { ...resolved, isFromMe: false };
            })();
    } catch (err: unknown) {
      deps.log.warn(
        { err, chatId: input.chatId },
        "agent: could not resolve this message's reply-quote — continuing without it",
      );
    }
  }
  const prompt = buildTurnPrompt(context, effectiveText ?? "", repliedTo);
  const sendInput = await buildSendInput(prompt, input.image);

  const onPermission = buildPermissionHandler({
    db: deps.db,
    clock: deps.clock,
    senderJid: input.senderJid,
    chatId: input.chatId,
    permittedTools: new Set(fullPermittedTools),
    log: deps.log,
    dryRun: deps.dryRun,
    browserAmbientScope,
    writeAllowlist: deps.writeAllowlist,
    workspaceAmbientScope,
  });

  // Merged rather than two separate `env` writers: `SessionOptions.env` is
  // one object, and `exactOptionalPropertyTypes` means it must be omitted
  // entirely (not `undefined`) when there's nothing to set at all.
  //
  // Two independent leaks stacked here (found and fixed together,
  // 2026-08-15 — a real incident, not a hypothetical): (1) a spawned
  // `claude-cli` subprocess inherits this process's full environment by
  // default (`vendor/rocky-proxy/core/src/profile.ts`'s `withClaudeProfile`'s
  // `{...process.env, ...extra}` merge), including a real
  // `ANTHROPIC_API_KEY` if `.env` has one; AND (2) upstream
  // `ClaudeCliProvider.createSession` used to *also* unconditionally
  // re-inject `process.env.ANTHROPIC_API_KEY` into `options.env` on top of
  // whatever this call site set, clobbering any override before it ever
  // reached the subprocess. Fixing only (2) (the vendor patch — see
  // `vendor/rocky-proxy/README.md`'s patch-tracking list) left (1) fully
  // intact and the incident fully reproducible; the override below alone,
  // tried before (2) was found, did nothing because (2) silently overwrote
  // it. Both together, verified live: a real session with a real
  // (empty-balance) `ANTHROPIC_API_KEY` present in `.env` reported
  // `account.apiKeySource: "none"` and completed successfully on the
  // subscription. Empty string, not `undefined` — `SessionOptions.env` is
  // typed `Record<string, string>`, and empty string was separately
  // verified (a raw `claude -p` call) to be treated identically to "unset"
  // by Claude Code's own key check, so no unsafe cast is needed for a
  // `undefined` this codebase doesn't actually require. Conditional on the
  // provider because `"claude"` (the *other* registered provider) is the
  // direct API-key path and legitimately needs this key.
  const sessionEnv = {
    ...(deps.claudeConfigDir ? { CLAUDE_CONFIG_DIR: deps.claudeConfigDir } : {}),
    ...(deps.provider === "claude-cli" ? { ANTHROPIC_API_KEY: "" } : {}),
    ...(execSandbox?.env ?? {}),
  };

  const sessionOptions = {
    model: deps.mainModel,
    systemPrompt,
    allowedTools: [...fullPreApprovedTools],
    // Removes the CLI's built-ins from her context outright — see
    // `DENIED_BUILTIN_TOOLS`. Defence in depth behind `permissions.ts`, not a
    // replacement for it. `Bash` is the one entry ever removed from this
    // list, and only for a turn holding `use_shell` — see
    // `resolveDisallowedBuiltinTools`'s own doc comment.
    disallowedTools: [...resolveDisallowedBuiltinTools(hasShellCapability)],
    mcpServers: fullMcpServers,
    permissionMode: "default" as const,
    ...(Object.keys(sessionEnv).length > 0 ? { env: sessionEnv } : {}),
    // The real, settings-file-configured sandbox (plan 0005 Phase 4) —
    // only ever attached for a turn holding `use_shell`. See
    // `exec-sandbox.ts` and the vendor patch that wires this through
    // (`vendor/rocky-proxy/README.md`'s patch-tracking section).
    ...(execSandbox ? { providerOptions: { settings: execSandbox.settings } } : {}),
  };

  const session = await deps.sessionFactory.createSession(deps.provider, sessionOptions, {
    onPermission,
  });
  const usedProvider = deps.provider;

  const state: {
    text: string;
    isError: boolean;
    errorDetail: string | null;
    costUsd?: number;
  } = {
    text: "",
    isError: false,
    errorDetail: null,
  };

  // Shows "typing…" for the duration of the turn, refreshed periodically —
  // WhatsApp's own presence expires after roughly 10s if nothing renews it
  // (github.com/WhiskeySockets/Baileys/issues/866), and a Claude turn
  // routinely runs longer than that. `capabilities.typingIndicator` is
  // checked once here rather than inside the interval — it can't change
  // mid-turn. Fired once immediately (no reason to wait a full refresh
  // interval before the first one appears) and explicitly cleared to
  // "paused" in the `finally` below rather than left to expire on its own,
  // so it doesn't visibly linger past the point the reply actually sends.
  const TYPING_REFRESH_MS = 8_000;
  const whatsapp = deps.whatsapp;
  let typingTimer: ReturnType<typeof setInterval> | undefined;
  if (whatsapp?.capabilities.typingIndicator) {
    const refreshTyping = () => {
      void whatsapp.setTyping(input.chatId, "composing").catch(() => {});
    };
    refreshTyping();
    typingTimer = setInterval(refreshTyping, TYPING_REFRESH_MS);
    typingTimer.unref?.();
  }

  try {
    session.send(sendInput);
    for await (const event of session.events) {
      if (consumeEvent(event, state) === "done") break;
    }
    if (state.isError) {
      deps.log.error(
        {
          senderJid: input.senderJid,
          errorDetail: state.errorDetail,
          usedProvider,
        },
        "agent: turn ended with a backend-surfaced error event",
      );
    } else {
      deps.log.info(
        { senderJid: input.senderJid, usedProvider, costUsd: state.costUsd },
        "agent: turn completed",
      );
    }
  } catch (cause) {
    deps.log.error(
      { err: cause, senderJid: input.senderJid, usedProvider },
      "agent: turn failed with an uncaught error",
    );
    state.isError = true;
  } finally {
    if (typingTimer) clearInterval(typingTimer);
    if (whatsapp?.capabilities.typingIndicator) {
      await whatsapp.setTyping(input.chatId, "paused").catch(() => {});
    }
    // Torn down with the session, not left running past this one turn —
    // matches the fresh-per-turn lifecycle `tools/memory/server.ts`'s doc
    // comment describes. A close failure is logged, never rethrown: the
    // reply has already been assembled by this point, and a leaked
    // listener on an ephemeral port is a resource leak worth knowing about,
    // not a reason to fail a turn that otherwise succeeded.
    await session.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the turn's own session",
      );
    });
    await memoryServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn memory tool server",
      );
    });
    await archiveServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn archive tool server",
      );
    });
    await recallServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn recall tool server",
      );
    });
    await rosterServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn roster tool server",
      );
    });
    await rolesServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn roles tool server",
      );
    });
    await connectionsServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn connections tool server",
      );
    });
    await automationsServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn automations tool server",
      );
    });
    await workspaceServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn workspace tool server",
      );
    });
    await browserServer?.close().catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to close the per-turn browser tool server",
      );
    });
  }

  // Plan 0005 Phase 3 — recorded after the session is fully closed, using
  // the real cost `consumeEvent` captured from the backend's own
  // `ResultEvent.usage.costUsd`. Best-effort: a failure to record must never
  // fail a turn that otherwise succeeded (the reply is already assembled),
  // logged rather than swallowed so a real ledger gap is at least visible.
  let usageWarning: string | null = null;
  if (deps.organizationId !== null && state.costUsd !== undefined) {
    await recordUsage(deps.db, {
      organizationId: deps.organizationId,
      kind: "main_turn",
      model: deps.mainModel,
      costUsd: state.costUsd,
    }).catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "agent: failed to record this turn's usage cost — the reply is unaffected",
      );
    });
    const capAfterThisTurn = await checkUsageCap(
      deps.db,
      deps.organizationId,
      deps.clock(),
      deps.chapterTimezone,
      deps.usageMonthlyCapUsd,
      deps.usageWarnThresholdFraction,
    ).catch(() => null);
    usageWarning = capAfterThisTurn ? usageWarningLine(capAfterThisTurn) : null;
  }

  // Both markers stripped from the same raw text. Order does not matter — each
  // matches its own pattern — but they must both run, or an unstripped marker
  // reaches the chat as literal `[[...]]` noise.
  const { text: stickerStripped, sticker: rawSticker } = extractStickerMarker(state.text);
  const { text: retractStripped, retract } = extractRetractMarker(stickerStripped);

  // The hard backstop — applied regardless of whether the model actually
  // heeded `buildExpressionDirective`'s pre-generation directive above. This,
  // not the directive, is what actually guarantees a suppressed marker never
  // reaches the chat.
  const { text: budgetEnforced, sticker } = enforceExpressionBudget(
    retractStripped,
    rawSticker,
    expressionBudget,
  );
  const text = capEmojiDensity(budgetEnforced);

  // Fired after the reply is already assembled, never before and never
  // gating it — memory.md's write path is explicitly "not latency-
  // sensitive." `effectiveText` (typed text, or a successfully transcribed
  // voice note — plan 0005 Phase 8) may be non-null while `sourceMessageId`
  // is null (recording failed, or this was a redelivered duplicate — see
  // `recordInboundMessage`'s doc comment); either way there is nothing to
  // extract against, so this is skipped rather than attempted with a
  // placeholder id.
  let memoryNote = "";
  if (effectiveText !== null && input.sourceMessageId !== null) {
    const outcome = await extractMemoriesFromTurn(
      deps.db,
      deps.confirmationClassifier,
      { log: deps.log, embedder: deps.embedder },
      {
        senderJid: input.senderJid,
        isGroup: input.isGroup,
        chatId: input.chatId,
        sourceMessageId: input.sourceMessageId,
        messageText: effectiveText,
        observedAt: input.sentAt,
        turn: turnScope,
        organizationId: deps.organizationId,
      },
    ).catch((err: unknown) => {
      deps.log.error(
        { err, senderJid: input.senderJid },
        "memory: extraction failed for this turn — the reply is unaffected",
      );
      return null;
    });
    memoryNote = describeExtraction(outcome);
  }

  // Same deterministic-append reasoning as `memoryNote` — the model never
  // sees or writes this line (`usage/cap.ts`'s `usageWarningLine`).
  const usageNote = usageWarning ? `\n\n${usageWarning}` : "";

  // `[[break]]` splitting is structural, not content — it runs last, after
  // sticker/retract/expression-budget/emoji-density have already acted on
  // the *whole* text (`agent/bubble-marker.ts`'s own header comment).
  // `memoryNote`/`usageNote` (deterministic, never-model-authored) attach to
  // the **last** segment only — never split across a `[[break]]` the model
  // chose, and never their own extra bubble.
  //
  // Appended deterministically rather than described by the model, which
  // never sees the extraction result: this is *data* about the person's own
  // record, and core rule 2 keeps data out of the persona's hands. It is also
  // the only reason a wrong supersession is catchable — the person is the one
  // who can say "no, I never said that", and they can only say it if they are
  // told.
  const appendedSuffix = memoryNote + usageNote;
  let replySegments: readonly string[] | null;
  if (text.length > 0) {
    const bubbles = deps.multiBubbleEnabled ? extractBubbleMarkers(text) : [text];
    replySegments = bubbles.map((bubble, i) =>
      i === bubbles.length - 1 ? bubble + appendedSuffix : bubble,
    );
  } else {
    // Mirrors the pre-multi-bubble behaviour exactly: when the model said
    // nothing at all, `memoryNote` wins over `usageWarning` if both exist
    // (never both combined here — there is no preceding text to separate
    // them from, and this edge case predates this feature).
    const fallback = memoryNote || usageWarning || null;
    replySegments = fallback !== null ? [fallback] : null;
  }

  return {
    // Equal to `text + memoryNote + usageNote` only when `replySegments`
    // has exactly one entry — with the feature disabled, always; with it
    // enabled (since PR #28's opt-in-to-opt-out flip), only when the reply
    // genuinely had nothing to split, never guaranteed just because the
    // model didn't use `[[break]]` (corrected here, code review, PR #28 —
    // this comment previously stated that stale guarantee). `.join` on a
    // one-element array inserts no separator either way, so the disabled
    // case is still a strict, verified-identical superset of the
    // pre-multi-bubble behaviour.
    replyText: replySegments !== null ? replySegments.join("\n\n") : null,
    replySegments,
    sticker,
    retract,
    isError: state.isError,
  };
}

/**
 * One sentence about what changed in the person's own record, or "" when
 * nothing did.
 *
 * Deliberately says the *old* wording as well as the new. "Noted" alone tells
 * someone nothing they can check; quoting what was replaced is what turns a
 * silent overwrite into something a person can object to in the next breath —
 * which is exactly what did not happen when a fabricated correction destroyed a
 * true row (plan 0001, P1).
 */
function describeExtraction(
  outcome: Awaited<ReturnType<typeof extractMemoriesFromTurn>> | null,
): string {
  if (outcome === null) return "";
  const parts: string[] = [];

  for (const r of outcome.replaced) {
    parts.push(
      `(Noted — "${r.newContent}" now replaces what I had before: "${r.previousContent}". Tell me if that's wrong.)`,
    );
  }
  for (const k of outcome.kept) {
    // `reason` distinguishes why this wasn't superseded — see
    // `KeptContradiction`'s own doc comment. `"no-reply-path"` is not
    // actually reachable through this function today (`alwaysExtract`'s
    // outcome never reaches a reply at all), but rendering the right text
    // for it now, rather than always claiming "shared", closes a latent
    // trap for a future caller that combines the two.
    const why =
      k.reason === "shared" ? "that one has been shared with others" : "of how it was recorded";
    parts.push(
      `(Noted "${k.newContent}", but I've kept "${k.keptContent}" too rather than replacing it, because ${why}. Tell me which should stand.)`,
    );
  }

  return parts.length === 0 ? "" : `\n\n${parts.join("\n")}`;
}
