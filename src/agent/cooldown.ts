/**
 * A per-chat "she just spoke here, give it a moment" gate, shared by every
 * *soft* trigger rule (`agent/triggers.ts`) — never by the mention/command
 * rule, which is an explicit request and must always be answered.
 *
 * Extracted out of `relevance.ts`, which used to own this privately, for two
 * reasons. First, the cooldown was attached to the wrong rule: the classifier
 * rule had it, while the free name-keyword rule — the one that actually costs
 * a full model session plus an MCP server spawn plus a message posted to the
 * group — short-circuited past it and had no rate limit of any kind. Second,
 * a cooldown owned per-rule is the wrong unit anyway: what a human notices is
 * Anya replying three times in a row in one conversation, regardless of which
 * rule decided each reply.
 *
 * In-memory, not DB-backed — fine for ADR 0008's one-Anya-per-org,
 * single-process model; a multi-instance deployment would need a shared
 * store (flagged, not silently assumed away — same note `message-volume.ts`
 * carries).
 */
import type { Clock } from "../lib/time.js";

export interface ChatCooldown {
  /**
   * Is this chat currently off-limits — either inside a cooldown window, or
   * with another evaluation already in flight for it?
   *
   * The in-flight half matters as much as the window. `handle-message.ts`
   * dispatches every inbound message as its own detached async body, so a
   * burst in one chat produces N concurrent evaluations; with only a
   * timestamp to check, all N read it before any of them had finished
   * awaiting and written it back, and all N fired. That is verbatim the
   * behaviour a cooldown exists to prevent, and a burst of three is nowhere
   * near the volume cap that might otherwise have caught it.
   */
  isBlocked(clock: Clock, chatId: string): boolean;
  /**
   * Marks an evaluation for this chat as in flight and returns the release.
   * Callers must call it (a `finally` block), or the chat stays blocked.
   *
   * Deliberately separate from `isBlocked` rather than a single
   * "claim-or-fail" call, because the two rules need different shapes: the
   * name-keyword rule has nothing to hold (it never awaits), while the
   * classifier rule must hold across its API round trip.
   */
  hold(chatId: string): () => void;
  /** Opens a fresh window measured from `clock()` at the moment of the call.
   * Call this *after* any await, not with a timestamp captured before one —
   * otherwise the window is silently shortened by the round-trip latency. */
  start(clock: Clock, chatId: string): void;
}

export function createChatCooldown(cooldownMs: number): ChatCooldown {
  const until = new Map<string, number>();
  const inFlight = new Set<string>();

  /**
   * Drop windows that have fully elapsed. Today's key space is bounded by
   * `configuredGroups`, which is built once at boot and never mutated, so
   * this is not fixing a live leak — it is what stops one appearing the day
   * that list becomes dynamic or a soft rule is ever applied to DMs.
   */
  function evictExpired(now: number): void {
    for (const [chatId, expiry] of until) {
      if (expiry <= now && !inFlight.has(chatId)) until.delete(chatId);
    }
  }

  return {
    isBlocked(clock, chatId) {
      if (inFlight.has(chatId)) return true;
      const expiry = until.get(chatId);
      if (expiry === undefined) return false;
      const now = clock().getTime();
      if (now < expiry) return true;
      until.delete(chatId);
      return false;
    },

    hold(chatId) {
      inFlight.add(chatId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight.delete(chatId);
      };
    },

    start(clock, chatId) {
      const now = clock().getTime();
      evictExpired(now);
      until.set(chatId, now + cooldownMs);
    },
  };
}
