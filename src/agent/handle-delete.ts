/**
 * Plan 0006 D8 — deletion-aware auto-forget. Kept separate from
 * `handle-message.ts`, which is deliberately scoped to the reply pipeline
 * only (its own header comment): this handles a different inbound event
 * entirely, with no trigger gate, no session, and no reply of its own.
 *
 * Deterministic, code-only (core rule 1 — the decision to act is code, the
 * model never sees this event at all): a person deleting their own message
 * for everyone is treated as the same signal as them invoking `/forget` on
 * any memory solely sourced from it, and reuses `forgetMemory` verbatim —
 * the exact function `/forget` already uses — rather than inventing a
 * second tombstone path.
 */
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import { findMessageByProviderId, markRetracted, type InboundDelete } from "../transport/index.js";
import { findSelfAuthoredMemoriesBySourceMessage, forgetMemory } from "../memory/repository.js";

export interface HandleDeleteDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
}

const DELETE_FORGET_REASON = "source message deleted by author";
const DELETE_RETRACT_REASON = "deleted for everyone by the author";

/**
 * Fire-and-forget, same posture as `handleIncomingMessage` — never awaited by
 * the caller for its own sake, errors are logged and swallowed rather than
 * thrown, since there is no reply in flight for a failure here to endanger.
 */
export async function handleDeletedMessage(
  deps: HandleDeleteDeps,
  event: InboundDelete,
): Promise<void> {
  try {
    const original = await findMessageByProviderId(deps.db, event.chatId, event.providerMessageId);
    if (original === null) {
      // Ordinary and common: a deletion for a message this deployment never
      // recorded (predates it, arrived with no resolvable id, or simply
      // never triggered extraction). Nothing to do.
      return;
    }

    // The admin-delete guard. A WhatsApp group admin can delete-for-everyone
    // a message they did not send — `event.deletedByJid` is who performed
    // the delete, not necessarily who wrote it (see `InboundDelete`'s own
    // doc comment). Only the original author retracting their *own* words
    // triggers anything here; an admin cleanup of someone else's message
    // must never be read as that person recanting what they said.
    if (event.deletedByJid !== original.senderJid) {
      deps.log.debug(
        {
          chatId: event.chatId,
          deletedByJid: event.deletedByJid,
          originalSenderJid: original.senderJid,
        },
        "memory: a message was deleted by someone other than its author — not auto-forgetting anything",
      );
      return;
    }

    // The same self-retraction Anya’s own `[[retract]]` marks
    // (`handle-message.ts`), now for a human deleting their own message for
    // everyone. Found in review (plan 0007 scenario 22): this column was
    // previously set only by that one path, so a human’s own
    // delete-for-everyone — a leaked phone number, a wrong figure — left
    // `retractedAt` null and the row, body intact, fully quotable. WhatsApp had
    // already removed it from every client; Anya could still surface it.
    // Placed after, not before, the admin-delete guard immediately above:
    // this must fire only when the author retracted their own words, never
    // when an admin cleaned up someone else’s message — exactly the
    // distinction that guard already computes, reused rather than
    // re-derived.
    await markRetracted(deps.db, deps.clock, [original.id], DELETE_RETRACT_REASON);

    const candidates = await findSelfAuthoredMemoriesBySourceMessage(
      deps.db,
      original.id,
      original.senderJid,
    );
    if (candidates.length === 0) return;

    let forgotten = 0;
    for (const candidate of candidates) {
      // `forgetMemory`'s own `subjectJid = callerJid` check is a real second
      // guard here, independent of `findSelfAuthoredMemoriesBySourceMessage`'s
      // own filter — even a bug in that query could not forget a row that
      // isn't `original.senderJid`'s own.
      const outcome = await forgetMemory(
        deps.db,
        original.senderJid,
        candidate.id,
        DELETE_FORGET_REASON,
        deps.clock(),
      );
      if (outcome.result === "forgotten") forgotten++;
    }

    deps.log.info(
      { sourceMessageId: original.id, forgotten },
      "memory: forgot self-authored memories after their source message was deleted",
    );
  } catch (cause) {
    deps.log.error(
      { err: cause, chatId: event.chatId },
      "memory: handling a delete event failed — nothing was forgotten this time",
    );
  }
}
