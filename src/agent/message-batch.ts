/**
 * Debounces rapid consecutive text messages from the same sender in the same
 * chat into one merged agent turn, instead of `message-queue.ts`'s own
 * status quo: one independent turn per bubble, only ever ordered against
 * each other, never combined. That module's own doc comment already names
 * the gap this closes — "the second turn's context read sees the first
 * turn's own reply already recorded, so it can react to it naturally" is a
 * fine story for a genuine follow-up sent a few seconds later, but it's a
 * real, live bug for someone correcting themselves mid-burst: Anya answers
 * bubble 1 literally, then has to awkwardly walk it back across however
 * many more bubbles follow, and — worse — a bare "yes" to a pending write
 * confirmation can be approved and acted on before "wait, no, don't" is
 * even read, because `message-queue.ts` only guarantees *order*, not that
 * the second message arrives before the first's turn finishes deciding
 * anything.
 *
 * Real, named prior art for this exact pattern (verified directly against
 * primary sources, not summarized secondhand — 2026-08-15):
 * - OpenClaw's own shipped `messages.inbound.debounceMs`
 *   (docs.openclaw.ai/concepts/messages): WhatsApp defaults to 5000ms,
 *   Discord/Slack to 1500ms; media/attachments bypass debounce and flush
 *   immediately; control commands bypass entirely.
 * - Hermes Agent (github.com/NousResearch/hermes-agent, issue #2434) proposed
 *   the identical pattern for Discord/Telegram, citing OpenClaw as precedent,
 *   3000-5000ms per platform.
 * - A real, running n8n community implementation (10s window, resets on
 *   every new message) explicitly flags its own gap: no maximum-wait cap,
 *   so someone typing continuously with gaps just under the window would
 *   never get a reply at all.
 *
 * `DEBOUNCE_MS`/`MAX_WAIT_MS` below reflect an operator decision made with
 * that research in hand: 5000ms matches OpenClaw's own real, shipped
 * WhatsApp-specific default (the platform most comparable to this one, and
 * more tuned to it than Discord/Slack's snappier defaults); `MAX_WAIT_MS`
 * is this codebase's own addition on top of every source above, closing the
 * exact gap the n8n writeup admits it doesn't solve.
 *
 * Keyed per **(chatId, senderJid)**, not chatId alone — every source found
 * was a 1:1 chat example, where that distinction is moot. It is not moot in
 * a group: two different people typing near-simultaneously must never be
 * folded into one merged "turn", or Anya would be reacting to two unrelated
 * people's messages as if they were one train of thought.
 *
 * Disclosed, accepted side effect: `message-volume.ts`'s per-chat rolling
 * counter (feeding the opt-in relevance classifier's volume cap, default
 * off) is recorded once per merged *turn* in `handle-message.ts`, not once
 * per raw bubble — a debounced burst of several quick corrections from one
 * person now counts as one increment of "chat activity" instead of several.
 * Judged acceptable rather than fixed: that counter exists to bound a
 * *group's* real cost from many distinct people talking, and one person's
 * own burst being counted once is arguably the more accurate read of "one
 * conversational event" anyway — not treated as a bug needing its own fix.
 *
 * In-memory, per-process — same posture and same disclosed limitation as
 * `message-volume.ts`'s own cooldown state and `message-queue.ts`'s own
 * ordering: correct for ADR 0008's one-process deployment model, would need
 * a shared store for a future multi-instance one.
 */
import type { Clock } from "../lib/time.js";
import type { InboundMessage, Jid } from "../transport/types.js";

/** OpenClaw's own real, shipped WhatsApp default — see this file's header. */
export const DEBOUNCE_MS = 5000;
/** This codebase's own addition: a hard ceiling on top of the debounce
 * window above, so a continuous run of messages (each arriving before the
 * previous one's debounce window closes) still gets a reply within a bounded
 * time, rather than the timer resetting forever. */
export const MAX_WAIT_MS = 25000;

export interface BatchedMessage {
  readonly message: InboundMessage;
  /** `recordInboundMessage`'s result for `message` — already recorded by the
   * time this reaches the batcher; batching only ever changes when a turn
   * starts and what text feeds it, never the archive itself. */
  readonly sourceMessageId: string | null;
}

/** One merged turn's worth of bubbles, oldest first. */
export type BatchGroup = readonly BatchedMessage[];

function batchKey(chatId: Jid, senderJid: Jid): string {
  return `${chatId}::${senderJid}`;
}

/**
 * A voice note or image is its own complete, distinct thought — unlike a
 * rapid-fire run of short text corrections, delaying it to see if more text
 * follows has no batching benefit and only adds latency to something that
 * often needs its own immediate reaction. Matches OpenClaw's own real,
 * documented choice (media/attachments flush immediately, bypassing
 * debounce entirely). A message with no text and no media either (a bare
 * sticker, a reaction, a poll vote) also bypasses — there's nothing to
 * merge with a future bubble's text, and the existing "nothing for the
 * model to respond to" check downstream already handles it exactly as
 * before this module existed.
 */
function bypassesBatching(message: InboundMessage): boolean {
  return message.image !== null || message.voiceNote !== null || message.text === null;
}

interface PendingBatch {
  entries: BatchedMessage[];
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface MessageBatcher {
  /**
   * Submit one already-recorded inbound message. Returns zero or more
   * "turn groups" that the caller must process immediately, strictly in
   * the returned order, before returning control — never re-entrant with
   * `onIdleFlush` below, which only ever fires later, from a real timer.
   *
   * - Empty array: folded into a pending batch; nothing to do right now.
   *   Its eventual flush arrives later via `onIdleFlush`, unless a further
   *   message extends or force-flushes it first.
   * - `[[entry]]`: this one message bypasses batching (media, or no
   *   pending batch existed) — process it alone, immediately.
   * - `[oldGroup, [entry]]`: a pending batch for this sender existed when a
   *   bypassing message arrived — the old batch must be processed first
   *   (chronologically earlier), then the new message on its own.
   * - `[wholeGroup]`: the max-wait ceiling was reached — flush everything
   *   accumulated so far, including this message, right now.
   */
  submit(clock: Clock, entry: BatchedMessage): readonly BatchGroup[];
}

/**
 * Collapses a `BatchGroup` into one synthetic `InboundMessage` for the
 * trigger gate and `runTurn` to reason about, joining each bubble's text
 * with a newline in arrival order. Every batched entry is guaranteed
 * non-bypassing (see `bypassesBatching`), so every one of them has non-null
 * text — a single-entry bypass group (an image, a voice note, a bare
 * sticker) is passed through here too, for one uniform call site, and comes
 * back with that one message's own fields untouched.
 *
 * Identity fields (`id`, `chatId`, `senderJid`, `image`, `voiceNote`, ...)
 * are taken from the **last** bubble — the same "most recent message for
 * reply threading and IDs" convention OpenClaw's own real implementation
 * uses. `isMentioned`/`isCommand` are OR'd and `mentionedJids` unioned
 * across the whole group instead: a mention or command anywhere in a burst
 * should count for the merged turn, not only if it happened to land in the
 * final bubble.
 */
export function mergeBatchMessages(group: BatchGroup): InboundMessage {
  const last = group[group.length - 1]!.message;
  if (group.length === 1) return last;

  const text = group
    .map((entry) => entry.message.text)
    .filter((t): t is string => t !== null)
    .join("\n");
  const isMentioned = group.some((entry) => entry.message.isMentioned);
  const isCommand = group.some((entry) => entry.message.isCommand);
  const mentionedJids = [
    ...new Set(group.flatMap((entry) => entry.message.mentionedJids)),
  ];

  return { ...last, text, isMentioned, isCommand, mentionedJids };
}

export function createMessageBatcher(
  debounceMs: number,
  maxWaitMs: number,
  onIdleFlush: (group: BatchGroup) => void,
): MessageBatcher {
  const pending = new Map<string, PendingBatch>();

  function flush(key: string): BatchGroup {
    const batch = pending.get(key);
    if (!batch) return [];
    clearTimeout(batch.timer);
    pending.delete(key);
    return batch.entries;
  }

  return {
    submit(clock, entry) {
      const key = batchKey(entry.message.chatId, entry.message.senderJid);

      if (bypassesBatching(entry.message)) {
        const flushed = flush(key);
        return flushed.length > 0 ? [flushed, [entry]] : [[entry]];
      }

      const now = clock().getTime();
      const existing = pending.get(key);
      if (existing) clearTimeout(existing.timer);

      const startedAt = existing?.startedAt ?? now;
      const entries = existing ? [...existing.entries, entry] : [entry];
      const elapsed = now - startedAt;
      const remainingMaxWait = maxWaitMs - elapsed;

      if (remainingMaxWait <= 0) {
        pending.delete(key);
        return [entries];
      }

      const delay = Math.min(debounceMs, remainingMaxWait);
      const timer = setTimeout(() => {
        pending.delete(key);
        onIdleFlush(entries);
      }, delay);
      pending.set(key, { entries, startedAt, timer });
      return [];
    },
  };
}
