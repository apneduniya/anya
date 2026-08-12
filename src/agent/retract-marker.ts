/**
 * The `[[retract]]` convention: Anya ends a reply with this marker when she has
 * just said something she should not have said here, and `handle-message.ts`
 * deletes her previous turn's messages from the chat for everyone.
 *
 * **A marker rather than an MCP tool, and that is the whole design.** A tool
 * call would be write-classified and therefore go through the confirmation gate
 * (ADR 0011 §5) — which would leave the leaked message sitting in the group
 * while Anya asks permission to unsend it, and the confirmation exchange itself
 * would draw attention to it. The gate exists to stop unapproved effects on
 * other people; here the effect *protects* the person who was exposed, and delay
 * is the harm. So this runs immediately, in the same turn, like the sticker
 * marker it is modelled on (ADR 0012).
 *
 * This is not the exception to "the decision to speak is deterministic code"
 * (core rule 1) that it first looks like. That rule governs deciding to *speak*
 * — proactive output to a room, where a wrong call means saying something nobody
 * asked for. Retraction is the inverse: it only ever removes Anya's **own**
 * words, from the chat they were said in. A false positive costs one message
 * that she can simply say again; a false negative leaves someone's private
 * information on a group's screen. Between those two, judgement should err
 * toward acting, and the model is the only thing in the loop that can read "hey,
 * don't say that here" and understand what it refers to.
 *
 * The guardrails are structural rather than a matter of the model behaving:
 * there is no parameter here at all, so it cannot name a message. It reaches
 * exactly one thing — the run of messages Anya herself last sent in this same
 * chat (`loadLastOutboundRun`) — and it cannot touch a human's message, an older
 * conversation, or another chat, because nothing in the pipeline accepts an id
 * from her.
 */

const MARKER_PATTERN = /\[\[retract\]\]/gi;

export interface ExtractedRetraction {
  readonly text: string;
  /** True when at least one marker was present. Repeats collapse to one
   * retraction — retracting a run twice is meaningless, and the second call
   * would find nothing to delete anyway. */
  readonly retract: boolean;
}

export function extractRetractMarker(rawText: string): ExtractedRetraction {
  let retract = false;
  const text = rawText
    .replace(MARKER_PATTERN, () => {
      retract = true;
      return "";
    })
    .trim();
  return { text, retract };
}

/**
 * What Anya is told about the convention.
 *
 * Deliberately narrow about *when*: "someone objects to what you just said"
 * rather than "when you think it was a mistake". A broad instruction invites her
 * to retract things that merely read awkwardly, and every retraction is visible
 * to the room as a message vanishing — which is itself attention-drawing, so it
 * should happen when it is actually warranted.
 */
export function buildRetractInstruction(): string {
  return (
    `If someone tells you that something you just said should not have been said in this chat — ` +
    `that it was private, or not for this group — end your reply with the marker [[retract]] on ` +
    `its own. That deletes your own previous messages in this chat for everyone. Use it when the ` +
    `objection is about what you disclosed, not when someone simply disagrees with you or dislikes ` +
    `the answer, and never use it to remove something merely because it was inconvenient. You can ` +
    `only ever delete your own messages, never anyone else's.`
  );
}
