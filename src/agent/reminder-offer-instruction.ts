/**
 * Closes a real, confirmed gap found 2026-08-22 investigating a chapter
 * member's question ("did Anya set up a reminder for Krish's meeting?"): no.
 * `memory/extract.ts` correctly stored the fact ("I have a full GDG core
 * team meeting tomorrow at 10 pm," confidence 1) — but storing a fact and
 * acting on its time-bound part are different things, and nothing bridges
 * them. Extraction is passive and silent by design (memory.md: it must never
 * gate or affect the reply itself), so a time-bound commitment just becomes
 * a fact someone could later *ask* about, never something anyone gets
 * reminded of. `automations` table check, same investigation: zero rows,
 * ever, in this deployment.
 *
 * The fix is not a new mechanism — `tools/automations/`'s `create_automation`
 * already exists, is mounted for everyone with no capability gate, and
 * already carries plan 0004's own single confirmation before it goes live
 * (operator decision: "automation should run by its own... " requires that
 * one confirmation, and only that one). The gap was purely that nothing ever
 * told the model this tool is the right response to a time-bound commitment
 * — she knew the tool existed (capability-summary block, `buildCapability-
 * SummaryBlock`) but had no reason to reach for it unprompted.
 *
 * Deliberately soft ("mention you can set one up," not "always create one"):
 * the existing write-confirmation gate on `create_automation` is what
 * actually prevents an unwanted standing automation, so this instruction can
 * afford to be generous about *offering* without needing its own separate
 * caution — a wrong offer costs nothing, a wrongly-created automation still
 * can't ship without a real "yes."
 *
 * Reconciled against `no-action-instruction.ts`, found in review: a message
 * stating a time-bound fact can otherwise read exactly like the "pure
 * announcement, nothing for you to do" shape that instruction tells the
 * model to leave unanswered. The two are not actually in tension — offering
 * a reminder is a real, useful thing to say, not a narration of the model's
 * own reasoning, so it was never the case this instruction meant to
 * discourage — but the instruction text says so explicitly now rather than
 * leaving it to be inferred.
 */
export function buildReminderOfferInstruction(): string {
  return (
    `If a message states something with a specific future date or time that people would plausibly ` +
    `want to be reminded about — a meeting, a deadline, a ticket launch, an event start — mention in ` +
    `your normal reply that you can set up an automatic reminder for it, and offer to do so. Don't do ` +
    `this for every fact with a date in it, only ones a reminder would genuinely help with. If they say ` +
    `yes (now or on a later turn), go ahead and call create_automation for it — it already asks for a ` +
    `confirmation before it actually goes live, so there's nothing extra to be cautious about here. ` +
    `Never create one without being asked first. This applies even to a message that otherwise reads ` +
    `like a pure announcement with nothing else for you to do — flagging a specific date or time worth ` +
    `a reminder is a genuinely useful thing to say, not the kind of unnecessary narration you should ` +
    `otherwise stay quiet about.`
  );
}
