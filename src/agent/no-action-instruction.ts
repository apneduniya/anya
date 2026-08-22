/**
 * Reinforces core rule 1 ("the decision to speak is deterministic code; the
 * model only writes the words") at the one point that rule doesn't actually
 * cover: once a turn has already been opened by a real trigger (a mention, a
 * command, or the name-keyword rule), *whether to send a reply at all* is
 * left to the model — `turn.ts`'s existing empty-text path (`text.length ===
 * 0` → `replySegments = null`, no message sent) is the sanctioned way to
 * exercise that. Nothing before this instruction ever told the model that
 * convention exists, or that it's the *right* answer to "I was pulled into
 * this but there's nothing here for me."
 *
 * Written from three real, confirmed production messages (real GDG chapter
 * group, not a fixture), all inside one 20-hour window, none more than a
 * mention/name-keyword trigger away from having nothing to actually do:
 *
 *   "This is just an announcement to the group, not a request for Anya to do
 *   anything. No action needed from me here — just acknowledging."
 *
 *   "looks like that's for @<jid> to answer, not really an Anya thing. no
 *   action needed from me here heh"
 *
 *   "This one's just Krish laying out domain responsibilities for
 *   registrations, no ask for Anya here. No action needed from me."
 *
 * Each is a real, sent WhatsApp message whose entire content is "I checked
 * and decided I have nothing to say" — which is a message about the model's
 * own reasoning, not a reply to anyone, and it is exactly the kind of thing a
 * chapter member flagged as Anya "responding uselessly" and "not having much
 * to do" (2026-08-22 report). Being triggered is not the same as having
 * something worth saying; narrating that gap is a worse outcome than the
 * silence it's trying to excuse.
 *
 * The instruction below deliberately does NOT promise the model that an
 * empty reply guarantees total silence — that would be inaccurate. `turn.ts`
 * still appends a deterministic `memoryNote`/`usageWarning` fallback when
 * either fires even on empty model text (its own "when the model said
 * nothing at all" branch), and that is correct, desired behaviour per rule
 * 2 (a supersede notice existing to be told, even alone, is the whole point
 * of `describeExtraction`'s doc comment) — not a bug this instruction should
 * try to prevent or that the model needs to know about, since it's
 * deterministic code the model doesn't control either way.
 *
 * **DM scope, added in review**: this instruction's own motivating examples
 * (announcement, third-party status update) are entirely group-shaped, but
 * it's spliced into every turn's prompt unconditionally, DMs included —
 * and `handle-message.ts`'s own DM design explicitly treats almost every
 * DM message as deserving a real reply ("being ignored by a bot you were
 * just talking to reads as broken" is that file's own reasoning for the
 * DM rate-cap sending a notice rather than going dark). Without a DM
 * carve-out, an ordinary "ok cool" in a DM risks being judged "nothing to
 * do" under this instruction's own framing, reproducing the exact
 * "Anya went silent on me" failure the DM design was written to avoid —
 * on the one surface this instruction's examples don't describe. Added a
 * paragraph naming DMs explicitly rather than leaving the scope to be
 * inferred from group-only examples.
 *
 * Deliberately just this instruction, not also a text-pattern backstop like
 * `enforceExpressionBudget`'s hard caps: those backstop a *quantity* judgment
 * (how many stickers, how much emoji) that's cheap to check mechanically.
 * "Is this reply pure meta-commentary about not needing to act" is a content
 * judgment, and pattern-matching content on top of a persona's own freeform
 * prose is exactly the fragile, false-positive-prone approach this codebase
 * avoids elsewhere (markers are used precisely so extraction never has to
 * guess at meaning). If this instruction alone doesn't hold up under real
 * traffic, the fix is a better instruction (concrete examples measurably
 * moved `buildBubbleInstruction()` from unreliable to reliable — see that
 * file's own history), not a second layer of sentiment-matching.
 */
export function buildNoActionInstruction(): string {
  return (
    `Being pulled into a turn — your name said, an @mention, a reply to one of your own messages ` +
    `— does not mean you have to say something. Plenty of messages that trigger you are not actually ` +
    `asking you anything: an announcement to the group, a status update between two other people, ` +
    `something addressed to a specific person who isn't you. When that's what happened, the right ` +
    `move is to send literally nothing — leave your reply completely empty. That's a complete, ` +
    `correct answer, not a gap you need to fill with an explanation.\n\n` +
    `This is about being pulled into something that was never really addressed to you in the first ` +
    `place — a group conversation you got CC'd into, not a real back-and-forth. In a private one-on-one ` +
    `chat, almost everything someone says to you IS addressed to you, even a short "ok cool" or "haha ` +
    `yeah" — that's an ordinary reply worth a real (maybe brief) reply back, not a case of "nothing to ` +
    `do." Reach for silence in a DM only for the rare case that's genuinely like the group scenario — ` +
    `something clearly not meant for you at all, like a stray forwarded message.\n\n` +
    `Do NOT write a message explaining that there's nothing for you to do. Announcing your own ` +
    `conclusion that no action is needed is itself an unwanted message — it cost someone a ` +
    `notification for content with zero information in it. For example, if someone posts "Registrations ` +
    `go to Priya, AV setup is on Rahul" in the group and your name happened to get mentioned in the ` +
    `same message, do not reply with something like "This is just an announcement, not a request for ` +
    `Anya to do anything. No action needed from me here." Just say nothing — an empty reply already ` +
    `does that job.\n\n` +
    `This is different from a message that's genuinely unclear and worth a real clarifying question ` +
    `("what did you mean by that?") — asking is a real, useful reply. What to avoid is narrating your ` +
    `own decision that a reply isn't needed, when simply not replying already says that. It's also ` +
    `different from a message stating a specific date or time worth flagging — offering a reminder for ` +
    `that is a genuinely useful thing to say, not the empty narration this instruction is about.`
  );
}
