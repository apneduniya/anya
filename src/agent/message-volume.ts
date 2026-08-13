/**
 * A generic per-chat rolling-window message counter — deliberately its own
 * small module, not baked into `triggers.ts`'s relevance rule, because
 * "how busy is this chat right now" is a reusable question a future rule
 * might also need to ask, not something only the classifier rule owns.
 *
 * In-memory, not DB-backed — acceptable for ADR 0008's one-Anya-per-org,
 * single-process deployment model; a future multi-instance deployment would
 * need this moved to a shared store (flagged here, same as `relevance.ts`'s
 * cooldown state, rather than silently assumed away).
 */
import type { Clock } from "../lib/time.js";

export interface MessageVolumeTracker {
  /** Records one message for this chat and returns how many messages this
   * chat has had within the trailing window, including this one. */
  recordAndCount(clock: Clock, chatId: string): number;
}

export function createMessageVolumeTracker(
  windowMs: number,
): MessageVolumeTracker {
  const timestampsByChat = new Map<string, number[]>();

  return {
    recordAndCount(clock, chatId) {
      const now = clock().getTime();
      const cutoff = now - windowMs;
      const kept = (timestampsByChat.get(chatId) ?? []).filter(
        (t) => t > cutoff,
      );
      kept.push(now);
      timestampsByChat.set(chatId, kept);
      return kept.length;
    },
  };
}
