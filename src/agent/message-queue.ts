/**
 * Serializes message processing per chat (plan 0005 Phase 8) — a real,
 * already-live gap this closes: `handle-message.ts`'s own doc comment
 * already admits "one sender can have two turns in flight at once" (the
 * confirmation-consuming race `permissions.ts` guards against), but that
 * admission was never extended to the *ordinary* case of three ordinary
 * messages arriving in the same chat within a few seconds of each other —
 * today, each independently triggered turn runs fully concurrently: three
 * simultaneous `runTurn` calls, three simultaneous context reads (each
 * possibly missing the others' in-flight writes), three replies that can
 * arrive out of order. Plan 0002 P28-P29 named this "literally unspecified
 * today"; this module is the actual policy.
 *
 * **Queue, not merge, not drop.** A later message waits for the earlier
 * one's entire turn to finish before its own turn starts — simple to
 * reason about, and correct for the common case (someone sends a
 * correction or a follow-up right after their first message): the second
 * turn's context read (`agent/history.ts`) sees the first turn's own reply
 * already recorded, so it can react to it naturally, the same way a human
 * reading the chat in order would.
 *
 * In-memory, per chat, not DB-backed — same posture and same disclosed
 * limitation as `message-volume.ts`'s own cooldown state: correct for
 * ADR 0008's one-process deployment model, would need a shared store for a
 * future multi-instance one.
 */

export interface ChatMessageQueue {
  /** Chains `task` onto whatever is already queued for `chatId`, returning
   * once `task` itself has actually run (not once it's merely been
   * queued) — so a caller that wants to `await` full completion still can,
   * while a fire-and-forget caller can ignore the returned promise exactly
   * as before this existed. A `task` that throws is caught and logged by
   * the caller, never here — this module only ever decides *order*, never
   * whether a failure should stop the chain (a later message must still
   * get its own turn even if an earlier one's turn threw). */
  enqueue(chatId: string, task: () => Promise<void>): Promise<void>;
}

export function createChatMessageQueue(): ChatMessageQueue {
  const tailByChat = new Map<string, Promise<void>>();

  return {
    enqueue(chatId, task) {
      const previous = tailByChat.get(chatId) ?? Promise.resolve();
      // `.catch(() => {})` on the chain link (not on the returned promise)
      // is deliberate: a prior message's task throwing must never poison
      // the chain for every message after it — the chain's own job is
      // sequencing, not surfacing errors, which `task`'s own caller already
      // handles.
      const next = previous.catch(() => {}).then(task);
      tailByChat.set(
        chatId,
        next.catch(() => {}),
      );
      return next;
    },
  };
}
