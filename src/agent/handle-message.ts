/**
 * The shared "given an inbound message, decide whether Anya responds and do
 * so" sequencing — extracted out of `src/index.ts`'s `onMessage` closure so
 * `scripts/mock-whatsapp.ts` exercises the exact same pipeline as production,
 * not a hand-copied twin that could quietly drift from it.
 *
 * Deliberately thin: every actual rule lives elsewhere (`identity/trigger.ts`'s
 * `isTriggered`, `identity/access.ts`'s `resolveAccess`, `turn.ts`'s `runTurn`)
 * — this file only sequences calls to them and dispatches the reply, matching
 * `agent/`'s "must not contain business rules" charter
 * (docs/architecture.md §3): the rules stay owned by the modules that already
 * owned them, this is not a second copy of any of them.
 */
import { readFile } from "node:fs/promises";
import { recordAttachment } from "../attachments/repository.js";
import type { AttachmentStore } from "../attachments/types.js";
import type { ChapterGroup } from "../identity/groups.js";
import type { Organization } from "../identity/organization.js";
import { isTriggered, loadGroupMemberships, resolveAccess } from "../identity/index.js";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import {
  countMessagesSince,
  loadLastOutboundRun,
  markRetracted,
  recordInboundMessage,
  recordOutboundMessage,
  type InboundMessage,
  type Jid,
  type WhatsAppTransport,
} from "../transport/index.js";
import type { MessageVolumeTracker } from "./message-volume.js";
import type { ChatMessageQueue } from "./message-queue.js";
import { mergeBatchMessages, type BatchGroup, type MessageBatcher } from "./message-batch.js";
import { STICKER_MANIFEST } from "./persona/stickers/manifest.js";
import { loadOpenConfirmation } from "./confirmation.js";
import { evaluateTriggers, type TriggerRule } from "./triggers.js";
import { runTurn, type RunTurnDeps } from "./turn.js";
import { chunkMessage } from "./chunk-message.js";
import type { Embedder } from "../embeddings/index.js";
import type { PipedreamConfig } from "../tools/pipedream/index.js";
import { checkWatchTriggers } from "../tools/automations/repository.js";
import { extractMemoriesFromTurn } from "../memory/extract.js";
import { deriveTurnScope } from "../scope/index.js";
import { checkUsageCap } from "../usage/cap.js";

/**
 * Length-proportional, clamped pacing between successive bubble/chunk sends
 * within one turn — short bubbles land around ~600-900ms, long ones cap
 * around ~2,500ms, matching typical human typing-plus-send cadence without
 * ever feeling sluggish. `multiplier` is `config.multiBubble.delayMultiplier`
 * (`0` disables pacing entirely, e.g. in tests) — the one operator-tunable
 * knob; the base/per-char/cap constants themselves are deliberately not
 * exposed as public API surface.
 */
function computeBubbleDelayMs(charCount: number, multiplier: number): number {
  const BASE_DELAY_MS = 600;
  const PER_CHAR_DELAY_MS = 10;
  const MAX_DELAY_MS = 2500;
  const raw = Math.min(BASE_DELAY_MS + charCount * PER_CHAR_DELAY_MS, MAX_DELAY_MS);
  return Math.round(raw * multiplier);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface MessageHandlerDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  readonly sessionFactory: RunTurnDeps["sessionFactory"];
  /** Narrower than the full `WhatsAppTransport` port — this function's
   * dependency surface stays exactly what it uses. `capabilities` is
   * needed to check `stickers`/`attachments` before ever attempting
   * `sendSticker`/`sendAttachment`. `sendAttachment` itself is only ever
   * called from inside `runTurn` (via `tools/archive/server.ts`'s
   * `send_attachment` tool, threaded through as `RunTurnDeps.whatsapp`) —
   * kept in this same Pick rather than a second one, since it's still the
   * same "exactly what this module's dependency surface uses" posture. */
  readonly transport: Pick<
    WhatsAppTransport,
    | "send"
    | "sendSticker"
    | "sendAttachment"
    | "deleteMessage"
    | "capabilities"
    | "markRead"
    | "setTyping"
  >;
  /** `messages.sourceVendor` — "zaileys" in production, "mock" for the local
   * testing environment (`scripts/mock-whatsapp.ts`). */
  readonly sourceVendor: string;
  readonly organization: Organization | null;
  /** Every group Anya listens in for this organization, keyed by JID —
   * loaded once at boot (`identity/groups.ts`). An empty map means no
   * `chapter_groups` rows exist yet, same "discovery mode" meaning
   * `configuredGroupJid: null` used to carry. */
  readonly configuredGroups: ReadonlyMap<string, ChapterGroup>;
  readonly configuredOrganiserDmJid: Jid | null;
  /** `config.whatsapp.creatorJids`, resolved to real `Jid`s at boot — real,
   * elevated authority, deliberately separate from the DB's own
   * presentation-only `organizations.creatorContacts`. Empty means nobody
   * configured one. */
  readonly configuredCreatorJids: ReadonlySet<Jid>;
  readonly pipedream: PipedreamConfig | null;
  readonly mintPipedreamToken: RunTurnDeps["mintPipedreamToken"];
  readonly mcpAccountSource: RunTurnDeps["mcpAccountSource"];
  readonly defaultCountry: RunTurnDeps["defaultCountry"];
  /** ADR 0014 — see `RunTurnDeps.embedder`. Passed straight through. */
  readonly embedder: Embedder | null;
  readonly mainModel: string;
  readonly provider: RunTurnDeps["provider"];
  readonly confirmationClassifier: RunTurnDeps["confirmationClassifier"];
  /**
   * ADR 0013's trigger-rule pipeline (`agent/triggers.ts`) — only ever
   * consulted for a *group* message (`identity/trigger.ts`'s bare
   * `isTriggered` remains the only rule for the organiser DM, unchanged).
   * `[mentionOrCommandRule]` reproduces exactly today's behaviour; a
   * deployment opts into more (name-keyword, the relevance classifier) by
   * composing a longer list at the composition root, never here.
   */
  readonly groupTriggerRules: readonly TriggerRule[];
  readonly volumeTracker: MessageVolumeTracker;
  /** Plan 0005 Phase 8 — serializes processing per chat so concurrent
   * messages in one chat don't start overlapping turns. Constructed once at
   * the composition root (`createChatMessageQueue()`), same lifetime as
   * `volumeTracker`. */
  readonly messageQueue: ChatMessageQueue;
  /** `message-batch.ts` — debounces rapid same-sender bubbles into one
   * merged turn instead of one per bubble. Constructed once at the
   * composition root with its own `onIdleFlush` closure wired to re-enter
   * `messageQueue` (a natural-timeout flush happens outside any already-
   * running queue task, so it must still go through the queue to serialize
   * against other concurrent activity in the same chat). */
  readonly messageBatcher: MessageBatcher;
  /**
   * Separate from `volumeTracker`, and separate on purpose. That one counts a
   * *group's* traffic to decide whether the paid relevance classifier is worth
   * running (ADR 0013); this one counts one *person's* DMs to bound cost now
   * that a DM needs no mention. Sharing one tracker would let a busy group
   * silence someone's DMs, which are unrelated conversations.
   */
  readonly dmVolumeTracker: MessageVolumeTracker;
  /** How many DM turns one contact may open per tracker window before Anya
   * pauses. Configured rather than hardcoded because the right number depends
   * on the chapter, not on this file. */
  readonly maxDmTurnsPerWindow: number;
  readonly dryRun: boolean;
  readonly writeAllowlist: RunTurnDeps["writeAllowlist"];
  /** `null` when R2 isn't configured (`attachments/r2.ts`'s `isR2Configured`)
   * — the feature simply doesn't activate, same posture as `notion` above. */
  readonly attachmentStore: AttachmentStore | null;
  readonly workspaceBaseDir: RunTurnDeps["workspaceBaseDir"];
  readonly workspaceQuotaBytes: RunTurnDeps["workspaceQuotaBytes"];
  readonly browserEnabled: RunTurnDeps["browserEnabled"];
  readonly browserContextRegistry: RunTurnDeps["browserContextRegistry"];
  readonly claudeConfigDir: RunTurnDeps["claudeConfigDir"];
  readonly checkClaudePermissionMode?: RunTurnDeps["checkClaudePermissionMode"];
  readonly whatsappSessionDir: RunTurnDeps["whatsappSessionDir"];
  readonly brokerEncryptionKey: RunTurnDeps["brokerEncryptionKey"];
  readonly chapterTimezone: RunTurnDeps["chapterTimezone"];
  readonly usageMonthlyCapUsd: RunTurnDeps["usageMonthlyCapUsd"];
  readonly usageWarnThresholdFraction: RunTurnDeps["usageWarnThresholdFraction"];
  readonly transcriber: RunTurnDeps["transcriber"];
  readonly multiBubbleEnabled: RunTurnDeps["multiBubbleEnabled"];
  /** `config.alwaysExtract.enabled` — off by default. When on, every recorded
   * inbound message (not just the one that triggers a turn) is passed
   * through `memory/extract.ts`'s classifier, closing the gap where a
   * time-bound fact stated in a message that never triggers Anya (no
   * mention, no name-keyword, relevance/continuation off or missed) was
   * simply never considered for extraction at all — see `handleIncoming-
   * Message`'s own call site for the full reasoning. */
  readonly alwaysExtractEnabled: boolean;
  /** Passed straight through to `runTurn` — see `RunTurnDeps.scheduleWaker`'s
   * own doc comment. Also used directly by this file: a matched `watch`
   * trigger (`checkWatchTriggers`, below) wakes the scheduler immediately,
   * independent of whether this message goes on to open a turn at all. */
  readonly scheduleWaker: RunTurnDeps["scheduleWaker"];
  /** `config.multiBubble.delayMultiplier` — multiplies the length-proportional
   * pacing delay this file computes between successive sends within one turn
   * (`0` disables the artificial pacing entirely). Not part of `RunTurnDeps`
   * — the pacing/typing-indicator loop lives here, not in `turn.ts`. */
  readonly bubbleDelayMultiplier: number;
  /** Overridable for tests only — defaults to a real `setTimeout`-based wait.
   * Same reasoning as every other injectable dependency in this codebase
   * (`clock`, `classify` overrides elsewhere): the pacing logic between
   * bubbles is worth testing deterministically and fast, not by actually
   * waiting real milliseconds. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Unconditional — every chat the account is in, independent of the trigger
 * gate and the configured-group check below, matching how
 * `recordInboundMessage` already behaves and the chat archive plan's own
 * "capture scope: every chat" decision. `sourceMessageId` being `null`
 * (recording failed, or this was a redelivered duplicate) means there is no
 * `messages` row to attach a captured object to, so this is skipped rather
 * than attempted with no FK target.
 *
 * Calls `message.attachment.download()` independently of whatever
 * `turn.ts` does with `message.image` later for the same message — see
 * `InboundAttachment`'s doc comment (`transport/types.ts`) on why calling
 * `download()` twice on the same message is a real but small bandwidth
 * cost, not a correctness risk, confirmed by reading zaileys' actual
 * implementation rather than assumed.
 */
export async function captureAttachment(
  deps: Pick<MessageHandlerDeps, "db" | "log" | "attachmentStore">,
  message: InboundMessage,
  sourceMessageId: string | null,
): Promise<void> {
  if (deps.attachmentStore === null) return;
  if (message.attachment === null) return;
  if (sourceMessageId === null) return;

  try {
    const bytes = await message.attachment.download();
    const key = `attachments/${sourceMessageId}`;
    await deps.attachmentStore.put(key, bytes, message.attachment.mimeType);
    await recordAttachment(deps.db, {
      messageId: sourceMessageId,
      r2Key: key,
      kind: message.attachment.kind,
      mimeType: message.attachment.mimeType,
      fileSize: bytes.byteLength,
      fileName: message.attachment.fileName,
    });
  } catch (err: unknown) {
    deps.log.error(
      { err, chatId: message.chatId, kind: message.attachment.kind },
      "failed to capture an inbound attachment",
    );
  }
}

/**
 * `config.alwaysExtract.enabled` (`ANYA_ALWAYS_EXTRACT_ENABLED`, off by
 * default) — runs `memory/extract.ts`'s classifier against a message that
 * was admitted (passed `processTurnForBatch`'s trigger-gate/access checks)
 * but never went on to open a real turn. Without this, that shape of
 * message is never even considered for extraction (`turn.ts`'s own call
 * site only ever sees a message that *did* trigger) — confirmed as a real
 * gap 2026-08-22: a stated meeting time and a ticket-launch time were only
 * captured because those particular messages happened to also trigger a
 * turn, and nothing guarantees that in general.
 *
 * **Must only ever be called from the one call site inside
 * `processTurnForBatch`, after the admission gate, in the `!triggered &&
 * !awaitingReply` branch** — see that call site's own comment. Two real
 * bugs, found in review, in the version of this function that used to run
 * from `handleIncomingMessage` at record time instead:
 *
 * 1. **Admission bypass.** Record time is *before* `processTurnForBatch`'s
 *    admission gate (configured group / organiser DM / creator / known
 *    member DM) ever runs. The only check the old call site had was
 *    `deps.organization !== null` — true for almost every real deployment —
 *    so a complete stranger DMing Anya's number, or a message in a group
 *    Anya sits in that was never configured as a chapter group, could be
 *    stored as an org-scoped memory purely because organization existed.
 *    `configured`/admission gate outputs were never consulted at all; they
 *    only ever gated later *visibility*, never whether extraction ran.
 * 2. **Extraction race.** Fired unawaited from `handleIncomingMessage`, so
 *    nothing serialized it against `runTurn`'s own (awaited) extraction call
 *    for the same message when that message *also* triggered a turn — both
 *    could read the same `getOwnRecord` "currently believed" snapshot before
 *    either wrote, and a rapid same-sender correction ("meeting's at 10pm" /
 *    "actually 11pm") could land as two independent, non-superseding rows
 *    instead of the second correcting the first.
 *
 * The new call site fixes both: it only ever runs past the admission gate,
 * and only in the branch that will *not* call `runTurn` — so this and
 * `runTurn`'s own extraction are mutually exclusive for any given message.
 * That guarantee holds *within one chat* (this and every other call in the
 * same chat are strictly ordered by `message-queue.ts`'s per-chat
 * serialization) — corrected in review, this previously overclaimed "never
 * concurrent" outright. Across two *different* chats for the same sender
 * (a configured group and their own DM, say), the two chats' queues run
 * fully concurrently by design, so a narrower cross-chat version of the
 * original race remains a disclosed, accepted residual risk, not something
 * this construction actually closes.
 *
 * Awaited by its caller (not fire-and-forget) for the same reason
 * `message-queue.ts` serializes turn processing per chat at all: the next
 * queued message in this chat must not start before this one's write has
 * landed, or the exact race above reappears one level up.
 *
 * Gated on the same org-wide usage cap `runTurn` checks before it starts a
 * session (`usage/cap.ts`) — found missing in review: without this, an org
 * already blocked over its monthly cap would have every triggered turn
 * correctly stop spending while this path kept calling the real classifier
 * on every admitted, untriggered message regardless. Fails open on its own
 * check failure, same posture as `runTurn`'s.
 *
 * **Narrower than "restores the guarantee," corrected in review**: this
 * stops *new* extraction spend once the org is already blocked, which is
 * real and worth having — but it doesn't make the guarantee whole. Neither
 * this call nor `runTurn`'s own pre-existing extraction call ever records
 * its own OpenAI classifier spend into `usage_records` at all (a disclosed,
 * scoped, org-wide gap this PR did not introduce — usage/cap.ts's own doc
 * comment already names cheap-model classifiers as "not yet wired into"
 * usage tracking). So extraction's real cost has never counted *toward*
 * the cap crossing the blocked threshold in the first place, for either
 * caller; this check only ever stops piling more of it on top once
 * something else's spend already tripped the cap.
 *
 * Passes `allowSupersede: false` — this path structurally cannot produce a
 * reply, so there is no message to carry `describeExtraction`'s supersede
 * notice through even in principle. Silently overwriting a stored fact with
 * nobody ever told is the exact plan-0001-P1 failure the shared-row
 * soft-supersede rule already exists to prevent for shared rows; this
 * applies that same "keep both rather than silently destroy one" posture
 * here, for every row, not just shared ones.
 *
 * **The real trade this makes, named rather than assumed away** (found in
 * review): a genuine self-correction stated across two untriggered messages
 * ("meeting's at 10pm" / "actually 11pm") now produces two permanently
 * *kept*, contradicting rows through this path alone, rather than the
 * second correcting the first — worse for recall quality than hard
 * supersession, in exchange for never silently destroying a row a
 * misclassification shouldn't have touched. Not literally unreconcilable:
 * `recall` surfaces every row for a subject regardless of kept/superseded
 * state, so a person asking "what do you know about the meeting" sees both
 * and can say which is right; and a *later triggered* message restating
 * the fact goes through `runTurn`'s own extraction (`allowSupersede`
 * defaults `true` there), which is shown both rows as candidates and can
 * still properly supersede one. So the contradiction is temporary and
 * discoverable, not permanent and hidden — but it is a real, live
 * contradiction sitting in the record until one of those two things
 * happens, not an edge case that resolves itself.
 *
 * **Not a gap, raised in review and rejected as one**: a message in a
 * WhatsApp group Anya sits in but that was never added to `chapter_groups`
 * (including during discovery mode, before an operator has seeded one at
 * all) is never considered for extraction, same as it's never considered
 * for anything else. That is the admission gate working as designed, not
 * a coverage hole in this feature specifically — extending extraction to
 * reach past it would silently reopen the exact admission-bypass bug this
 * file's own history above already fixed once. Memory only ever comes from
 * an admitted source; that is the whole point of gating this here at all.
 *
 * **Disclosed gap, found in review, not closed here**: a voice note is
 * skipped just like any other `message.text === null` case below, but for a
 * different reason than an image or sticker — a voice note's transcript
 * exists, it's just not resolved *yet*. `turn.ts`'s `resolveVoiceNote`
 * transcribes lazily, only once a turn has already been triggered, so at
 * this call site `message.text` is still `null` even for a voice note that
 * states exactly the kind of time-bound fact this feature exists to catch.
 * Closing this would mean transcribing every voice note in every admitted
 * chat regardless of whether it ever triggers Anya — a real, standing
 * Whisper-API cost this feature's own opt-in default doesn't currently
 * account for — so it's left open rather than silently expanding this
 * feature's cost profile without a decision to do that.
 */
async function alwaysExtract(
  deps: Pick<
    MessageHandlerDeps,
    | "db"
    | "log"
    | "clock"
    | "embedder"
    | "confirmationClassifier"
    | "organization"
    | "alwaysExtractEnabled"
    | "chapterTimezone"
    | "usageMonthlyCapUsd"
    | "usageWarnThresholdFraction"
  >,
  message: InboundMessage,
  sourceMessageId: string | null,
  // The admission gate's own already-resolved answer to "is this chat a
  // configured group" (`processTurnForBatch`'s `group` local) — passed in
  // rather than recomputed from `deps.configuredGroups`/`message.chatId`
  // here. Found in review: the recomputed version used a different
  // expression of the identical rule turn.ts's own call site already
  // computes, real drift risk since `configured` governs later visibility
  // (privacy-relevant) and now has two independent places to keep in sync
  // instead of one.
  isFromConfiguredGroup: boolean,
): Promise<void> {
  if (!deps.alwaysExtractEnabled) return;
  if (sourceMessageId === null) return;
  if (deps.organization === null) return;
  if (message.text === null || message.text.trim().length === 0) return;

  const usageCap = await checkUsageCap(
    deps.db,
    deps.organization.id,
    deps.clock(),
    deps.chapterTimezone,
    deps.usageMonthlyCapUsd,
    deps.usageWarnThresholdFraction,
  ).catch((err: unknown) => {
    deps.log.error(
      { err, chatId: message.chatId },
      "always-extract: usage cap check failed — failing open rather than blocking on a metering outage",
    );
    return null;
  });
  if (usageCap?.blocked) {
    // Logged, unlike an earlier version of this check — found in review:
    // turn.ts's identical check logs a warn with spentUsd/capUsd when a
    // triggered turn is blocked, so an operator debugging "why did the cap
    // trip" has a trace for that path. This one silently returned, so the
    // same org-wide event left zero signal for the untriggered-message
    // path specifically — worth knowing, since it means extraction quietly
    // stopped happening for a materially different reason than "nothing to
    // extract."
    deps.log.warn(
      { chatId: message.chatId, spentUsd: usageCap.spentUsd, capUsd: usageCap.capUsd },
      "always-extract: skipped — organization is over its monthly usage cap",
    );
    return;
  }

  const turn = deriveTurnScope({
    isGroup: message.isGroup,
    chatId: message.chatId,
    configuredGroupJids: isFromConfiguredGroup ? new Set([message.chatId]) : new Set(),
  });

  await extractMemoriesFromTurn(
    deps.db,
    deps.confirmationClassifier,
    { log: deps.log, embedder: deps.embedder },
    {
      senderJid: message.senderJid,
      isGroup: message.isGroup,
      chatId: message.chatId,
      sourceMessageId,
      messageText: message.text,
      observedAt: message.sentAt,
      turn,
      organizationId: deps.organization.id,
      allowSupersede: false,
    },
  ).catch((err: unknown) => {
    deps.log.error(
      { err, chatId: message.chatId },
      "always-extract: extraction failed for this message — continuing",
    );
  });
}

/**
 * Fire-and-forget by design, matching how `transport.onMessage`'s handler is
 * called today — errors are logged, never thrown back at the transport's
 * event emitter.
 *
 * Recording is `await`ed as the *first* step inside the one async body
 * below, not fired off separately alongside it — `agent/history.ts`'s
 * recent-history read (inside `runTurn` → `context.ts`) needs the current
 * message to already be in `messages` by the time it queries, and a
 * detached, unawaited insert racing that query was a real gap, not a
 * hypothetical one (a message could be read back as "history" before it was
 * even written, or missing entirely). A recording failure is still isolated
 * — caught and logged inline — so it can never block the trigger gate or a
 * reply the way an unguarded `await` would.
 */
export function handleIncomingMessage(deps: MessageHandlerDeps, message: InboundMessage): void {
  // Plan 0005 Phase 8 — serialized per chat (`message-queue.ts`), not fired
  // concurrently: three messages arriving in the same chat within a few
  // seconds used to start three simultaneous turns, each with its own
  // context read possibly missing the others' in-flight writes, and
  // replies that could arrive out of order. Different chats still run
  // fully concurrently — this only orders messages *within* one chat.
  void deps.messageQueue
    .enqueue(message.chatId, async () => {
      const sourceMessageId = await recordInboundMessage(
        deps.db,
        deps.clock,
        message,
        deps.sourceVendor,
      ).catch((err: unknown) => {
        deps.log.error({ err, chatId: message.chatId }, "failed to record inbound message");
        return null;
      });

      await captureAttachment(deps, message, sourceMessageId);

      // `message-batch.ts` decides whether this bubble joins a pending batch
      // (nothing to do right now — its eventual flush arrives later via
      // `onIdleFlush`, itself routed back through `messageQueue`) or must be
      // processed as one or more turn-groups immediately, in order — see
      // `MessageBatcher.submit`'s own doc comment for what each return shape
      // means. Never re-entrant with a timer-driven flush: both paths only
      // ever call `processTurnForBatch` from inside a `messageQueue` task.
      const groups = deps.messageBatcher.submit(deps.clock, {
        message,
        sourceMessageId,
      });
      for (const batchGroup of groups) {
        await processTurnForBatch(deps, batchGroup);
      }
    })
    .catch((err: unknown) => {
      deps.log.error({ err, chatId: message.chatId }, "agent turn failed");
    });
}

/**
 * The actual "does Anya react, and how" pipeline — one merged turn per
 * `BatchGroup` (usually one bubble, sometimes several debounced together by
 * `message-batch.ts`). Every reference to `message` below is the group's
 * merged synthetic message (`mergeBatchMessages`); `sourceMessageId` is the
 * *last* bubble's own recorded row id, used for extraction attribution and
 * `runTurn`'s own bookkeeping.
 *
 * `recordedMessageIds` is every bubble's row id, and is a different thing
 * from `sourceMessageId` on purpose (found in code review, 2026-08-19, two
 * confirmed bugs sharing one root cause). Batching records **N** rows in
 * `messages` — `handleIncomingMessage` calls `recordInboundMessage` per raw
 * bubble, before this function ever runs — and then fires exactly **one**
 * turn for them. Anything downstream that reasons about "the rows this turn
 * just added" therefore has to know about all N, not only the last one, or
 * it silently miscounts by however many bubbles the person happened to send:
 *
 * - the open-confirmation check below counts rows since the confirmation was
 *   raised, and a `<= 1` bound reads a two-bubble "yes" / "go ahead" as *two*
 *   later messages, i.e. "they moved on", dropping a real approval;
 * - `createSameSenderContinuationRule` excludes the current message from its
 *   own "what was the last row in this chat" query, and excluding only the
 *   last bubble leaves the *first* bubble sitting there as most-recent — a
 *   human row, never Anya — so the rule could never fire for a merged batch
 *   at all.
 *
 * Both are the same mistake: `1 message = 1 turn` stopped being true when
 * batching shipped, and these two call sites were not updated with it.
 *
 * **Maintenance note, found in review**: `alwaysExtract` is called at two
 * separate early-return sites below (the DM rate-cap pause, and the
 * `!triggered && !awaitingReply` branch) — both past the admission gate,
 * both in a branch that will not go on to call `runTurn`. This is the
 * *third* time this function's early-return shape has needed the exact
 * same fix applied at more than one site (see the batching note above for
 * the first two). If a future change adds another early return anywhere
 * between the admission gate and the eventual `runTurn` call — a new rate
 * limit, a new gate — it must call `alwaysExtract` first too, or the
 * untriggered-message extraction path silently regresses to the exact
 * coverage gap this feature exists to close, for whatever new condition
 * was just added.
 */
export async function processTurnForBatch(
  deps: MessageHandlerDeps,
  entries: BatchGroup,
): Promise<void> {
  const message = mergeBatchMessages(entries);
  const lastEntry = entries.at(-1);
  // `mergeBatchMessages` above already rejects an empty group, so this cannot
  // be reached — kept as a guard rather than a `!` for the same reason.
  if (!lastEntry) throw new Error("processTurnForBatch: empty batch group");
  const sourceMessageId = lastEntry.sourceMessageId;
  // `null` for a deduplicated redelivery, which records no row — so this is
  // genuinely "rows this batch added", not simply `entries.length`.
  const recordedMessageIds = entries
    .map((e) => e.sourceMessageId)
    .filter((id): id is string => id !== null);

  // Standing "watch for X" automations (plan 0004 follow-up, 2026-08-20) —
  // deliberately independent of the trigger gate below: a watch must fire
  // whether or not anyone addressed Anya directly. Checked against the
  // batch's merged text (`message`, not any one raw bubble) — a watched
  // keyword split across two debounced bubbles must still match. Best-effort,
  // same posture as `recordInboundMessage`/`captureAttachment` above: a
  // failure here must never block or delay the actual reply.
  if (deps.organization && message.isGroup && message.text) {
    const matched = await checkWatchTriggers(deps.db, deps.organization.id, {
      chatId: message.chatId,
      messageText: message.text,
      senderJid: message.senderJid,
      sentAt: message.sentAt,
    }).catch((err: unknown) => {
      deps.log.error(
        { err, chatId: message.chatId },
        "failed to check watch-automation triggers for this message",
      );
      return false;
    });
    // A real match means a firing is now genuinely due — wake the
    // scheduler immediately rather than leaving it to the next coarse poll
    // (`scheduler/waker.ts`).
    if (matched) deps.scheduleWaker?.wakeNow();
  }

  {
    // docs/architecture.md §5 steps 2-3: the trigger gate, then access
    // resolution. Anya only ever reacts within a configured group or the
    // pre-configured organiser DM — anything else gets silence, matching an
    // unrecognised sender's empty capability set (identity/access.ts),
    // enforced formally by agent/'s capability→tool mapping (ADR 0011 §3).
    const group = message.isGroup ? (deps.configuredGroups.get(message.chatId) ?? null) : null;
    const isFromConfiguredGroup = group !== null;
    const isFromOrganiserDm =
      !message.isGroup &&
      deps.configuredOrganiserDmJid !== null &&
      message.chatId === deps.configuredOrganiserDmJid;
    // Real, elevated authority (config/index.ts's `creatorJids` doc comment
    // has the full mechanism) — a DM check, same shape as the organiser DM
    // above, deliberately independent of `isFromCreatorContact` below
    // (the existing, unchanged, presentation-only DB honorific).
    // `chatId === senderJid` as well as `!isGroup` (added 2026-08-19, code
    // review). Both are a DM check and in a real WhatsApp DM the two JIDs are
    // the same value, so this changes no reachable behaviour today — it closes
    // an asymmetry that was genuinely the wrong way round. `resolveAccess`
    // grants the full `CAPABILITY_KEYS` set on this flag but then resolves the
    // capabilities *for* `contactJid: message.senderJid`, so `chatId` alone
    // decided the bypass while `senderJid` decided who received it. The
    // presentation-only `isFromCreatorContact` immediately below — which grants
    // nothing but an honorific — already guarded that the two agree, meaning the
    // cosmetic check was strictly stricter than the one with real authority
    // behind it. Whether a transport could ever surface a DM whose room and
    // sender disagree (LID addressing renders the same human two ways) is not
    // something this file should have to be sure about to stay safe.
    const isFromCreatorJid =
      !message.isGroup &&
      message.chatId === message.senderJid &&
      deps.configuredCreatorJids.has(message.chatId);

    // A "Creator" contact (`organizations.creatorContacts`) gets the same
    // DM admission and mention-free treatment as the organiser DM.
    // `creatorContacts` stays a capability no-op — `resolveAccess` never
    // reads it, only `agent/context.ts`'s presentation layer does — but
    // *whether a session opens at all* for a bare DM is a cost-control
    // decision (rule 6), not an authorization one, so there is no reason
    // someone Anya already calls "Creator" should face a stricter DM-mention
    // bar than an ordinary group member does below.
    const isFromCreatorContact =
      !message.isGroup &&
      message.chatId === message.senderJid &&
      (deps.organization?.creatorContacts.includes(message.senderJid) ?? false);

    // Any member of a configured group may DM her, not just the organiser.
    //
    // Until now every DM but the organiser's was dropped here, silently, which
    // made `whatdoyouknow` / `forget` / `share` unreachable for everyone else —
    // and memory.md's own principle is that "if a person cannot inspect their
    // own record, the record should not exist". It also made §4.1's "want to
    // continue in DM?" an offer Anya could never honour.
    //
    // Membership is the admission test, read fresh (`loadGroupMemberships`),
    // never a stored flag: someone who has left every group stops being able to
    // DM her on their next message, the same rule `scope/visible.ts` applies to
    // reading a group's memories. An unknown number gets silence rather than a
    // refusal — a stranger should learn nothing about whether this deployment
    // exists. Skipped outright (no DB round trip) when the organiser/creator-JID/
    // creator-contact checks above already admitted this sender.
    const isFromKnownMemberDm =
      !message.isGroup &&
      !isFromOrganiserDm &&
      !isFromCreatorJid &&
      !isFromCreatorContact &&
      message.chatId === message.senderJid &&
      (await loadGroupMemberships(deps.db, message.senderJid)).size > 0;

    // Discovery mode is a statement about *groups*, and it must stay one.
    // This warning used to sit above the DM check and return unconditionally,
    // which meant that on a fresh deployment — no `chapter_groups` rows, no
    // WHATSAPP_GROUP_JID — every message returned here, the organiser DM
    // included. That inverts the invariant the rest of the codebase is built
    // on (identity/access.ts: the organiser DM bypass exists precisely "so
    // the person setting things up is never locked out of the very system
    // they're setting up", and context.ts handles `organizationId: null` for
    // exactly this state). The operator would DM Anya to find out the group
    // JID and get silence, forever.
    if (message.isGroup && deps.configuredGroups.size === 0) {
      deps.log.warn(
        { chatId: message.chatId },
        "discovery mode: no chapter_groups seeded — seed a profile with at least one group (see identity/organization-profile.ts), then restart",
      );
      return;
    }

    if (
      !isFromConfiguredGroup &&
      !isFromOrganiserDm &&
      !isFromCreatorJid &&
      !isFromCreatorContact &&
      !isFromKnownMemberDm
    ) {
      return;
    }

    // A DM is a two-party chat; there is nobody else in it to be talking to, so
    // requiring "@anya" there is the reason ordinary back-and-forth kept
    // stalling — including a plain "yes" answering her own question. Groups keep
    // the full trigger discipline, which is where the social and cost problem
    // actually lives. This applies equally to the organiser DM and any
    // "Creator" contact, not just an ordinary group member's DM — none of
    // them should need to type a mention or a `/` command to have a plain
    // back-and-forth.
    //
    // The cap is what replaces the mention as cost control, and for the same
    // reason it must cover all three: removing the mention requirement removes
    // the one thing that used to bound how many sessions a single DM could
    // open. One person cannot run up an unbounded number of sessions by
    // messaging her repeatedly, and going over it is said out loud rather than
    // met with silence — being ignored by a bot you were just talking to reads
    // as broken.
    if (isFromOrganiserDm || isFromCreatorJid || isFromCreatorContact || isFromKnownMemberDm) {
      const recentDms = deps.dmVolumeTracker.recordAndCount(deps.clock, message.chatId);
      if (recentDms > deps.maxDmTurnsPerWindow) {
        deps.log.warn(
          { senderJid: message.senderJid, recentDms },
          "agent: DM rate cap reached for this contact — replying once, then staying quiet",
        );
        if (recentDms === deps.maxDmTurnsPerWindow + 1) {
          await deps.transport.send(
            message.chatId,
            "Anya's had a lot of messages from you in a short while, so she's going to pause here. Try again a bit later.",
          );
        }
        // Found in review: this return used to skip `alwaysExtract` outright
        // — an admitted DM sender (organiser/creator/known member) over the
        // rate cap would silently lose any time-bound fact stated for the
        // rest of the window, even though the whole point of this feature
        // is to catch messages exactly like this one, which need no session
        // opened for them. The rate cap bounds sessions, not this.
        await alwaysExtract(deps, message, sourceMessageId, isFromConfiguredGroup);
        return;
      }
    }

    // If Anya asked this person a yes/no question in this chat and is still
    // waiting, their next message here IS the answer, and it must be heard.
    //
    // Found by walking the confirmation flow through `pnpm mock:whatsapp`, and
    // it made the whole gate unreachable rather than merely awkward.
    // `checkPendingConfirmation` lives inside `runTurn` (`turn.ts`), which only
    // runs *after* the trigger gate below — so a perfectly natural "yes go
    // ahead", carrying no mention and no command prefix, was dropped here and
    // the classifier never saw it. Anya asked "confirm and I'll do it?", the
    // person said yes, and nothing happened, forever. No unit or live test could
    // catch it: every one of them (this file's included) calls `runTurn` or
    // `checkPendingConfirmation` directly and so starts *past* this gate.
    //
    // Still deterministic code deciding whether to open a session, not a model
    // opinion (core rule 1, and rule 6's "sessions are gated by an explicit
    // trigger") — the trigger is "a row exists", a plain indexed lookup. It also
    // cannot be used to get Anya's attention unprompted: the row only exists
    // because she herself opened it one turn earlier.
    //
    // Checked before the rule pipeline rather than as a rule inside it because
    // it must apply to the organiser DM too, and the pipeline is group-only.
    // One indexed read per otherwise-untriggered message, on a path that already
    // does a write per message (`recordInboundMessage`) — not a new order of
    // magnitude.
    // Bounded to the *next* message, not "while a row is open".
    //
    // `loadOpenConfirmation` matches any unresolved row, and the classifier
    // returns early on "unclear" without resolving one. So a single ambiguous
    // reply used to turn the confirmation into a standing trigger: every later
    // message from that sender opened a full session, skipping the trigger
    // pipeline entirely — no cooldown, no volume cap, no mention needed — in a
    // group, and paying a classifier call per message. It also self-renewed,
    // because a retried write opens a fresh row with a new expiry, so chatting
    // about anything else kept the loop alive indefinitely. That defeats core
    // rule 6, whose whole point is that a session is a deliberate cost.
    //
    // The intent was always "their next message is the answer", which is a
    // position in the conversation rather than a duration — so it is counted.
    //
    // The bound is `recordedMessageIds.length`, not a literal `1` (fixed
    // 2026-08-19, code review — see this function's own header for the shared
    // root cause). Every bubble of this turn is already recorded by the time
    // this runs, so a batched reply legitimately contributes more than one
    // row: someone answering a group confirmation with "yes" and "go ahead"
    // a second apart lands two rows, one merged turn, and the old `<= 1`
    // scored that as "they sent two messages since, so they've moved on" —
    // dropping a real approval on the floor and, in a group with no mention
    // and the soft rules off by default, replying nothing at all. Comparing
    // against the rows *this turn itself* added restores the original
    // "their next message is the answer" meaning, one bubble or four.
    //
    // `max(1, …)` because a deduplicated redelivery records no row: the
    // count would then be 0 and the person's genuine reply must still count
    // as their next message rather than being scored as no message at all.
    const open =
      message.text === null
        ? null
        : await loadOpenConfirmation(deps.db, deps.clock, message.senderJid, message.chatId);
    const awaitingReply =
      open !== null &&
      (await countMessagesSince(deps.db, message.chatId, message.senderJid, open.createdAt)) <=
        Math.max(1, recordedMessageIds.length);
    if (awaitingReply) {
      deps.log.debug(
        { chatId: message.chatId, senderJid: message.senderJid },
        "agent: triggered by an open write-confirmation awaiting this person's reply",
      );
    }

    // None of the four mention-free DM paths (organiser, creator JID, Creator
    // contact, known group member) run the group rule pipeline — a DM is a
    // two-party chat with nobody else to address, so there's no "tag her
    // explicitly" convention to begin with. A group message runs the full
    // pipeline (ADR 0013), whose first rule (`mentionOrCommandRule`) always
    // wins outright at zero cost, same as today, before any later, more
    // expensive rule gets a turn.
    let triggered: boolean;
    if (isFromConfiguredGroup) {
      const recentMessageCount = deps.volumeTracker.recordAndCount(deps.clock, message.chatId);
      const verdict = await evaluateTriggers(deps.groupTriggerRules, {
        message,
        recentMessageCount,
        recordedMessageIds,
      });
      if (verdict.triggered) {
        deps.log.debug(
          {
            chatId: message.chatId,
            rule: verdict.rule,
            detail: verdict.detail,
          },
          "agent: triggered",
        );
      } else {
        deps.log.debug(
          { chatId: message.chatId, rule: verdict.rule, recentMessageCount },
          "agent: not triggered — no rule in the pipeline matched this message",
        );
      }
      triggered = verdict.triggered;
    } else {
      triggered =
        isFromOrganiserDm ||
        isFromCreatorJid ||
        isFromCreatorContact ||
        isFromKnownMemberDm ||
        isTriggered(message);
    }
    if (!triggered && !awaitingReply) {
      // This is the one place `alwaysExtract` may run — deliberately past
      // the admission gate above (line ~540-548), not at record time in
      // `handleIncomingMessage`. Found in review, 2026-08-22: calling it
      // before admission meant ANY message this WhatsApp number ever
      // received — a stranger's DM, a message in an unconfigured group
      // Anya happens to sit in — could be stored as an org-scoped memory
      // the moment `ANYA_ALWAYS_EXTRACT_ENABLED=true`, purely because
      // `deps.organization !== null`. `configured`/admission only ever
      // gated later *visibility*, never whether extraction ran at all.
      //
      // Also deliberately gated on `!triggered` (not just "admitted"): a
      // triggered message already gets extracted by `runTurn` itself at
      // the end of its own turn, so this only ever runs for the message
      // shape it exists to cover — admitted, but never otherwise opening a
      // turn. That removes the race this used to have with `runTurn`'s own
      // extraction call for the *same* message (two concurrent
      // `getOwnRecord` reads racing each other's writes) — the two call
      // sites are now mutually exclusive by construction, not just
      // "disclosed and accepted."
      //
      // Awaited, not fire-and-forget: this chat's next queued message must
      // not start processing (and possibly extract for the same sender)
      // before this one's write has landed — same reasoning `message-
      // queue.ts` already serializes turn processing for.
      await alwaysExtract(deps, message, sourceMessageId, isFromConfiguredGroup);
      return;
    }

    // Nothing for the model to respond to — checking text alone here would
    // silently drop every uncaptioned image (a real bug this project caught
    // before it shipped, not a hypothetical one) or every voice note (plan
    // 0005 Phase 8: `turn.ts` transcribes lazily, so `text` is still `null`
    // here even for a real, addressed voice note). Ordered *before*
    // `resolveAccess` deliberately: this is a free field check, that is a DB
    // round trip, and there is no point resolving capabilities for a message
    // there is nothing to reply to.
    if (message.text === null && message.image === null && message.voiceNote === null) return;

    // Marked read only here, past both gates above — a message Anya is
    // silently ignoring (untriggered, or triggered but with nothing to
    // reply to) never gets a blue tick, the same "the decision to engage is
    // deterministic code" posture core rule 1 already applies to speaking.
    // Marking every message in a group read regardless would make her look
    // like she's watching everything and ignoring most of it, which reads
    // worse than today's silence, not better. Fire-and-forget: `markRead`
    // never throws (see the port's own doc comment), and a missing tick is
    // cosmetic, never worth delaying or failing this turn over.
    //
    // Every bubble in `entries` gets its own tick, not just the merged
    // `message` above — `message` shares the *last* bubble's own read-
    // receipt key (`mergeBatchMessages`), so ticking only it would leave
    // every earlier bubble in a debounced batch looking permanently unread.
    if (deps.transport.capabilities.readReceipts) {
      for (const e of entries) void deps.transport.markRead(e.message);
    }

    // No domainId for the organiser DM (org-wide trust, ADR access.ts) or an
    // org-wide group; a domain-tagged group (e.g. "Web3") scopes this one
    // action to that domain in addition to org-wide grants — never instead
    // of them (identity/capabilities.ts's resolveCapabilities). Spread, not
    // `domainId: group?.domainId ?? undefined` — exactOptionalPropertyTypes
    // treats an explicit `undefined` differently from an absent key.
    const capabilities = await resolveAccess(
      deps.db,
      {
        isFromOrganiserDm,
        isFromCreatorJid,
        organization: deps.organization,
        contactJid: message.senderJid,
        ...(group?.domainId ? { domainId: group.domainId } : {}),
      },
      deps.log,
    );

    const result = await runTurn(
      {
        db: deps.db,
        clock: deps.clock,
        log: deps.log,
        sessionFactory: deps.sessionFactory,
        organizationId: deps.organization?.id ?? null,
        pipedream: deps.pipedream,
        mintPipedreamToken: deps.mintPipedreamToken,
        mcpAccountSource: deps.mcpAccountSource,
        defaultCountry: deps.defaultCountry,
        embedder: deps.embedder,
        mainModel: deps.mainModel,
        provider: deps.provider,
        confirmationClassifier: deps.confirmationClassifier,
        dryRun: deps.dryRun,
        writeAllowlist: deps.writeAllowlist,
        whatsapp: deps.transport,
        attachmentStore: deps.attachmentStore,
        workspaceBaseDir: deps.workspaceBaseDir,
        workspaceQuotaBytes: deps.workspaceQuotaBytes,
        browserEnabled: deps.browserEnabled,
        browserContextRegistry: deps.browserContextRegistry,
        claudeConfigDir: deps.claudeConfigDir,
        checkClaudePermissionMode: deps.checkClaudePermissionMode,
        whatsappSessionDir: deps.whatsappSessionDir,
        brokerEncryptionKey: deps.brokerEncryptionKey,
        chapterTimezone: deps.chapterTimezone,
        usageMonthlyCapUsd: deps.usageMonthlyCapUsd,
        usageWarnThresholdFraction: deps.usageWarnThresholdFraction,
        transcriber: deps.transcriber,
        multiBubbleEnabled: deps.multiBubbleEnabled,
        scheduleWaker: deps.scheduleWaker,
      },
      {
        senderJid: message.senderJid,
        senderName: message.senderName,
        chatId: message.chatId,
        text: message.text,
        image: message.image,
        voiceNote: message.voiceNote,
        capabilities,
        isCreator: isFromCreatorJid,
        group,
        providerMessageId: message.id,
        sourceMessageId,
        sentAt: message.sentAt,
        isGroup: message.isGroup,
        repliedTo: message.repliedTo,
      },
    );

    if (result.isError) {
      deps.log.error({ chatId: message.chatId }, "agent: turn ended in error");
    }

    if (deps.dryRun) {
      if (result.replyText !== null || result.sticker !== null) {
        deps.log.info(
          {
            chatId: message.chatId,
            replyText: result.replyText,
            sticker: result.sticker,
          },
          "dryRun: would reply",
        );
      }
      return;
    }

    // Retraction runs BEFORE the new reply is sent, and that ordering is the
    // point: the leaked message should stop being visible at the earliest
    // possible moment, not after Anya has finished composing an apology about
    // it.
    //
    // Its outcome then changes what she says. Her reply was written before the
    // delete was attempted, so it may promise something that did not happen —
    // and "I've removed that" when the message is still on everyone's screen is
    // a worse failure than the leak itself, because the person stops worrying
    // about it. So a failure appends one deterministic sentence rather than
    // leaving her prose to speak for a result it could not know (core rule 2:
    // the persona wraps prose, facts are copied verbatim).
    let retractionNote = "";
    if (result.retract) {
      retractionNote = await retractPreviousTurn(deps, message);
    }

    // Guarded for the same reason the sticker send below is: `transport.send`
    // throws a VendorError whenever the socket isn't `connected`, which is a
    // routine condition during a reconnect, not a programming error. Left
    // unguarded it escaped to the outer catch and took the sticker block with
    // it — one dropped reply became a dropped reply *and* a dropped sticker,
    // logged only as the generic "agent turn failed".
    // `retractionNote` alone is enough to send. A reply consisting only of
    // `[[retract]]` strips to empty text, and appending the note inside this
    // branch meant a failed unsend produced total silence — the one outcome the
    // note exists to prevent. Attached to the *last* bubble, not the whole
    // joined text, so it reliably rides with the actual final thing she said
    // rather than an arbitrary `chunkMessage` cut point.
    const baseSegments = result.replySegments ?? [];
    const segments: readonly string[] =
      retractionNote.length === 0
        ? baseSegments
        : baseSegments.length > 0
          ? [...baseSegments.slice(0, -1), baseSegments[baseSegments.length - 1] + retractionNote]
          : [retractionNote.trim()];

    // Blank segments dropped before the length check, not after (added
    // 2026-08-20, code review). `segments.length > 0` alone was satisfied by
    // `[""]`, which then went all the way through `chunkMessage("") -> [""]`
    // to a real `transport.send(chatId, "")` — an empty WhatsApp message.
    // Traced end to end rather than assumed, and reachable in practice:
    // `extractBubbleMarkers("[[together]][[/together]]")` returns exactly
    // `[""]`, and a reply that is nothing but markers/whitespace lands there
    // too. `extractBubbleMarkers` deliberately keeps its own "never return
    // fewer than one entry" contract (callers depend on it), so the filter
    // belongs here, at the one place that actually turns a segment into a
    // send, rather than by weakening that contract for everyone.
    const sendableSegments = segments.filter((s) => s.trim().length > 0);
    if (sendableSegments.length > 0) {
      const sleep = deps.sleep ?? defaultSleep;
      let isFirstSend = true;
      // Plan 0005 Phase 8 — nested: each bubble (a `[[break]]`-delimited
      // segment, `turn.ts`'s own concern) may itself still need
      // `chunkMessage`'s mechanical length-based split (unchanged, still the
      // safety net for a single bubble over one WhatsApp bubble's real
      // limit). Sent strictly in order, one at a time: WhatsApp has no
      // built-in ordering guarantee across concurrent sends, and a person
      // reading "(2/3)" before "(1/3)" arrives would be worse than the wall
      // of text this exists to avoid. A failed chunk stops everything still
      // queued — a gap in the middle of a multi-part reply reads as broken,
      // not as "still coming".
      sendLoop: for (const bubble of sendableSegments) {
        for (const chunk of chunkMessage(bubble)) {
          if (!isFirstSend) {
            // Paced regardless of whether this boundary came from
            // `[[break]]` or from `chunkMessage`'s own overflow split — an
            // instant burst of back-to-back bubbles is jarring either way.
            const delayMs = computeBubbleDelayMs(chunk.length, deps.bubbleDelayMultiplier);
            if (deps.transport.capabilities.typingIndicator) {
              await deps.transport.setTyping(message.chatId, "composing");
            }
            await sleep(delayMs);
            if (deps.transport.capabilities.typingIndicator) {
              await deps.transport.setTyping(message.chatId, "paused");
            }
          }
          try {
            const sent = await deps.transport.send(message.chatId, chunk);
            isFirstSend = false;
            // Recorded only after a successful send, and only what was
            // actually delivered — a message that failed to send is not
            // part of the conversation and must not appear in the next
            // turn's history as though Anya had said it.
            await recordOutboundMessage(deps.db, deps.clock, {
              chatId: message.chatId,
              isGroup: message.isGroup,
              body: chunk,
              kind: "text",
              providerMessageId: sent.providerMessageId,
              sourceVendor: deps.sourceVendor,
            }).catch((err: unknown) => {
              deps.log.error(
                { err, chatId: message.chatId },
                "failed to record an outbound reply chunk — it was sent, but won't appear in this chat's history",
              );
            });
          } catch (err: unknown) {
            deps.log.error(
              { err, chatId: message.chatId },
              "agent: failed to send a reply chunk — any remaining chunks are skipped, not sent out of order",
            );
            break sendLoop;
          }
        }
      }
    }

    if (result.sticker !== null) {
      if (!deps.transport.capabilities.stickers) {
        deps.log.warn(
          { chatId: message.chatId, sticker: result.sticker },
          "agent: model chose a sticker but this transport doesn't support sending one",
        );
      } else {
        const entry = STICKER_MANIFEST[result.sticker];
        if (!entry) {
          // Unreachable given result.sticker is only ever set by
          // isStickerMood-validated data (sticker-marker.ts) — guarded
          // anyway rather than asserted, since STICKER_MANIFEST's index
          // signature can't prove it to the type checker.
          deps.log.error(
            { chatId: message.chatId, sticker: result.sticker },
            "agent: chosen sticker mood has no manifest entry — this should be unreachable",
          );
        } else {
          try {
            const bytes = await readFile(entry.path);
            const sentSticker = await deps.transport.sendSticker(message.chatId, bytes);
            // Recorded like any other outbound message, which it had not been.
            // Without a row there is no `providerMessageId`, so
            // `loadLastOutboundRun` cannot see it and a `[[retract]]` deletes
            // the text while leaving the sticker sitting in the group pointing
            // at a message that no longer exists — a partial retraction that
            // looks complete. Observed in the mock: one delete for a two-message
            // turn.
            await recordOutboundMessage(deps.db, deps.clock, {
              chatId: message.chatId,
              isGroup: message.isGroup,
              body: `[sticker: ${result.sticker}]`,
              kind: "sticker",
              providerMessageId: sentSticker.providerMessageId,
              sourceVendor: deps.sourceVendor,
            }).catch((err: unknown) => {
              deps.log.error(
                { err, chatId: message.chatId },
                "failed to record the outbound sticker — it was sent, but can't be retracted later",
              );
            });
          } catch (err: unknown) {
            deps.log.error(
              { err, chatId: message.chatId, sticker: result.sticker },
              "agent: failed to send the chosen sticker",
            );
          }
        }
      }
    }
  }
}

/**
 * Unsends Anya's previous turn in this chat, returning a sentence to append to
 * her reply when it did not fully work (empty string when it did).
 *
 * Every outcome is reported rather than any of them being silent. Nothing to
 * retract is itself worth saying: the model asked to take something back and
 * there was nothing there, so staying quiet would let her imply a deletion that
 * never happened.
 */
async function retractPreviousTurn(
  deps: MessageHandlerDeps,
  message: InboundMessage,
): Promise<string> {
  if (!deps.transport.capabilities.deleteForEveryone) {
    deps.log.warn(
      { chatId: message.chatId },
      "agent: [[retract]] requested but this transport cannot delete for everyone",
    );
    return " (Anya can't unsend messages here, so please disregard the message above.)";
  }

  const run = await loadLastOutboundRun(deps.db, deps.clock, message.chatId);
  if (run.length === 0) {
    deps.log.info(
      { chatId: message.chatId },
      "agent: [[retract]] requested but there was nothing of Anya's left to delete",
    );
    // Said, not swallowed. Her run can fall outside the lookback window in a busy
    // chat — more than ten other messages landing in the seconds a turn takes is
    // ordinary in a forty-person group — and returning "" there failed closed on
    // the deletion but open on the disclosure: nothing removed, and nothing said
    // about it, so the person believes the leak is gone.
    return " (Anya couldn't find that message to unsend — please disregard anything of hers above.)";
  }

  const deleted: string[] = [];
  for (const row of run) {
    try {
      const ok = await deps.transport.deleteMessage(message.chatId, row.providerMessageId);
      if (ok) deleted.push(row.id);
    } catch (err: unknown) {
      deps.log.error(
        { err, chatId: message.chatId },
        "agent: failed to delete one of Anya's messages during a retraction",
      );
    }
  }

  // Only what actually disappeared is marked. A row marked retracted while the
  // message is still on screen would make the audit trail say the opposite of
  // what the room can see.
  await markRetracted(
    deps.db,
    deps.clock,
    deleted,
    // The requester's own words are deliberately NOT stored here. This reason is
    // written by this codebase; the message that prompted it is already in
    // `messages` with its own row, so nothing is lost and no untrusted text
    // enters a column that later gets rendered.
    "retracted at a participant's request",
  ).catch((err: unknown) => {
    deps.log.error(
      { err, chatId: message.chatId },
      "agent: deleted the messages but failed to mark them retracted",
    );
  });

  if (deleted.length === run.length) return "";
  return " (Anya couldn't unsend all of that — WhatsApp only allows it for a short while after sending — so please disregard anything of hers still above.)";
}
