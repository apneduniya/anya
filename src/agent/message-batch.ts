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
 * The debounce/max-wait window is now `config.messageBatching`
 * (`ANYA_MESSAGE_DEBOUNCE_MS`/`ANYA_MESSAGE_MAX_WAIT_MS`), not a hardcoded
 * constant — see the two defaults' own doc comments in `config/index.ts` for
 * the full sizing history. Original launch defaults (5000ms/25000ms) matched
 * OpenClaw's own real, shipped WhatsApp-specific default at face value; a
 * real, live-tested user report the same day ("Anya is too slow") made that
 * 5000ms figure the actual, measured complaint — every single message, burst
 * or not, was paying a flat 5-second tax before a turn even started. Live
 * observation across four separate mock-whatsapp sessions never showed a
 * genuine self-correction burst with an inter-bubble gap over ~1.3 seconds,
 * so 5000ms was defending against a burst shape that never actually
 * occurred in practice while taxing the overwhelmingly more common single-
 * message case. Lowered to 2000ms/10000ms (same 5:1 ratio as the original)
 * — comfortable headroom above every observed real gap, well under half the
 * previous added latency.
 *
 * Keyed per **(chatId, senderJid)**, not chatId alone — every source found
 * was a 1:1 chat example, where that distinction is moot. It is not moot in
 * a group: two different people typing near-simultaneously must never be
 * folded into one merged "turn", or Anya would be reacting to two unrelated
 * people's messages as if they were one train of thought.
 *
 * Disclosed, accepted trade-off (Greptile P1, PR #20's own review, confirmed
 * real): `message-queue.ts`'s original guarantee — every message arriving in
 * a chat gets its turn strictly in arrival order, regardless of sender — no
 * longer fully holds once a message is deferred into a pending batch. A
 * batch's own eventual flush only reserves its place in that shared queue
 * at *flush* time (whenever its debounce/max-wait resolves), not at the
 * *first* bubble's own arrival time — so a different sender's message that
 * arrives later but resolves sooner (an image, a bypassing message, or a
 * batch with a shorter wait already in progress) can be replied to before
 * an earlier-arrived-but-still-debouncing sender's own turn ever starts.
 * Deliberately not "fixed" by reserving each batch's queue slot immediately
 * on arrival: doing so would force every *unrelated* sender's message in
 * the same chat to wait behind however long the first sender's own
 * debounce/max-wait takes to resolve (up to 25s) — trading a rare, mostly
 * harmless reply-order inversion for a real, guaranteed latency hit on
 * every other person's message, which is a worse regression than the one
 * it would fix. What the queue still fully guarantees, unchanged: no two
 * turns for the same chat ever run concurrently (this module never removes
 * a task from `messageQueue`'s serialization, it only changes *when* one is
 * added to it) — only reply *order* across different senders' independent
 * bursts is now best-effort, not strict.
 *
 * `message-volume.ts`'s per-chat rolling counter (feeding the opt-in
 * relevance classifier's volume cap, default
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
import type {
  InboundMessage,
  Jid,
  RepliedToAccessor,
  RepliedToMessage,
} from "../transport/types.js";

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
  return (
    message.image !== null ||
    message.voiceNote !== null ||
    message.text === null
  );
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
 * uses. `isMentioned`/`isCommand` are OR'd across the whole group instead: a
 * mention or command anywhere in a burst should count for the merged turn,
 * not only if it happened to land in the final bubble. `mentionedJids` is
 * scoped more narrowly than a blind union — see its own inline comment
 * below for why.
 *
 * `repliedTo` needs more than "pick one bubble's accessor" (Greptile P1
 * twice over, PR #20's own review, both verified real): the first attempt
 * here used the first non-null `repliedTo` in the group, which fixed
 * "an Anya reply-quote followed by a plain follow-up" but broke a
 * different, equally real case — a sender who quotes some *other*
 * participant first, then genuinely quotes Anya in a later bubble within
 * the same debounce window. `createReplyToAnyaRule` checks
 * `replied.isFromMe` after resolving the accessor; grabbing the first
 * bubble's reply-quote regardless of *who* it targets resolves to a
 * non-Anya message and makes the rule exit before it ever sees the later,
 * genuine one. Since `RepliedToAccessor` is deliberately lazy (resolving it
 * means reading zaileys' own quoted-message context, not free), merging
 * can't synchronously know "which bubble replied to Anya specifically" —
 * `mergedRepliedTo` below defers that resolution, trying each bubble's own
 * accessor in order and returning the first one that actually resolves to
 * `isFromMe: true` **and** carries real text (see its own doc comment for
 * why both, found on a later review); if none do, it falls back to
 * whichever bubble resolved first, preserving the original single-bubble
 * behaviour for "this replied to a human, not Anya" (the rule correctly
 * no-ops on that either way).
 */
export function mergeBatchMessages(group: BatchGroup): InboundMessage {
  const lastEntry = group.at(-1);
  // A BatchGroup is never empty by construction; throwing rather than
  // asserting means an invariant that ever breaks says so by name instead of
  // surfacing as a TypeError on a property access.
  if (!lastEntry) throw new Error("mergeBatchMessages: empty batch group");
  const last = lastEntry.message;
  if (group.length === 1) return last;

  const text = group
    .map((entry) => entry.message.text)
    .filter((t): t is string => t !== null)
    .join("\n");
  const isMentioned = group.some((entry) => entry.message.isMentioned);
  const isCommand = group.some((entry) => entry.message.isCommand);
  // Greptile P1 (round 4), verified real: `mentionedJids` has exactly one
  // consumer in this whole codebase — `triggers.ts`'s `createReplyToAnyaRule`
  // — and that rule's own pre-filter ("does *this* reply-quote's message
  // *also* explicitly mention someone else, meaning it's probably not meant
  // for Anya") only makes sense correlated with a single original message.
  // A blind union across the whole batch broke that: one bubble genuinely,
  // cleanly replying to Anya, plus a completely unrelated bubble mentioning
  // some other participant, would union that other JID in and make the
  // rule's synchronous pre-filter bail before it ever resolved the clean
  // reply-quote at all. Restricted to bubbles that themselves carry a
  // `repliedTo` — a plain bubble with no reply-quote of its own has nothing
  // to do with this rule's correlation and must not be able to poison a
  // genuine, unrelated reply elsewhere in the same burst. (A narrower,
  // still-real edge case this doesn't fully close: a *different*
  // reply-quoting bubble that mentions the very person *it* replied to can
  // still poison an otherwise-clean Anya reply in a third bubble — fully
  // closing that needs correlating with whichever bubble's repliedTo the
  // async resolution below actually selects as the winner, which the rule's
  // own synchronous, pre-resolution pre-filter structurally can't do. Not
  // fixed here — no report of it, and chasing an unreported, more contrived
  // nesting risks the same pattern already seen three times on this file.)
  const mentionedJids = [
    ...new Set(
      group
        .filter((entry) => entry.message.repliedTo !== null)
        .flatMap((entry) => entry.message.mentionedJids),
    ),
  ];
  const repliedTo = mergedRepliedTo(group);

  return { ...last, text, isMentioned, isCommand, mentionedJids, repliedTo };
}

/** See `mergeBatchMessages`'s own doc comment for why this can't just pick
 * one bubble's accessor synchronously. `null` only when nothing in the
 * group was a reply-quote of anything at all.
 *
 * A candidate must be `isFromMe` **and** carry real text (Greptile P1,
 * round 3, PR #20's own review, verified real): `createReplyToAnyaRule`
 * itself requires both — `replied.text === null` bails out right after the
 * `isFromMe` check, since there's no text left to judge directedness
 * against (a sticker Anya sent, say). The round-2 fix stopped at the first
 * `isFromMe: true` match regardless of whether it had text, so a bubble
 * quoting an earlier *textless* Anya message (a sticker) followed by one
 * genuinely quoting a *later*, text-bearing Anya message would still have
 * returned the textless one first — masking the one quote the rule could
 * actually evaluate. */
function mergedRepliedTo(group: BatchGroup): RepliedToAccessor | null {
  const accessors = group
    .map((entry) => entry.message.repliedTo)
    .filter((r): r is RepliedToAccessor => r !== null);
  const [firstAccessor] = accessors;
  // Destructuring instead of `accessors[0]!`: the length checks below are what
  // make the index safe, and TypeScript cannot see that — but a `const` from
  // destructuring narrows for free.
  if (!firstAccessor) return null;
  if (accessors.length === 1) return firstAccessor;

  return async () => {
    let firstResolved: RepliedToMessage | null = null;
    for (const accessor of accessors) {
      const resolved = await accessor();
      if (resolved !== null && resolved.isFromMe && resolved.text !== null) {
        return resolved;
      }
      if (firstResolved === null) firstResolved = resolved;
    }
    return firstResolved;
  };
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
