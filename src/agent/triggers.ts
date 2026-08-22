/**
 * ADR 0013: an ordered, extensible pipeline of trigger rules deciding
 * whether Anya responds to a *group* message beyond the original hard
 * trigger (an explicit @mention or command — `identity/trigger.ts`,
 * unchanged, still the only rule the organiser DM ever needs).
 *
 * Adding a rule means writing one function of this shape and appending it
 * to the list built in `src/index.ts`/`scripts/mock-whatsapp.ts` — nothing
 * else in this file, or in `handle-message.ts`, needs to change. Rules run
 * in order; the first one to return a verdict (not `null`) wins, so put
 * free/cheap rules before expensive ones — exactly why `mentionOrCommandRule`
 * and `createNameKeywordRule` are meant to sit ahead of
 * `createRelevanceClassifierRule` in the composed list.
 */
import type { Config } from "../config/index.js";
import { isTriggered } from "../identity/trigger.js";
import type { Db } from "../db/index.js";
import {
  isContinuationOfAnyaReply,
  resolveGenuineReplyAuthorship,
} from "../transport/repository.js";
import type { InboundMessage, InboundMessageKey, Jid } from "../transport/types.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import { createChatCooldown, type ChatCooldown } from "./cooldown.js";
import { createMessageVolumeTracker, type MessageVolumeTracker } from "./message-volume.js";
import { loadPersona } from "./persona/index.js";
import type { ClassifierReadiness } from "./classifier-readiness.js";
import { classifyNameMention, createRelevanceGate, type RelevanceGate } from "./relevance.js";
import { createReplyDirectednessGate, type ReplyDirectednessGate } from "./reply-directedness.js";

export interface TriggerEvalContext {
  readonly message: InboundMessage;
  /** How many messages this chat has had within the trailing volume window,
   * including this one (`message-volume.ts`) — available to any rule that
   * wants to reason about how busy the conversation currently is, not just
   * the relevance-classifier rule. */
  readonly recentMessageCount: number;
  /**
   * Every id `recordInboundMessage` returned for this turn — empty on a
   * deduplicated redelivery. `createSameSenderContinuationRule` needs these
   * to exclude the current message from its own "what was the last message
   * in this chat" query: by the time trigger evaluation runs, this message
   * is already the most recent row in `messages`, so without excluding it,
   * that query would always see the current message itself (never Anya) as
   * most recent, and the rule would silently never fire.
   *
   * A list rather than a single id (fixed 2026-08-19, code review): message
   * batching records one row per raw bubble and then runs one turn for all
   * of them, so "this message" is genuinely N rows. Excluding only the last
   * bubble left the *first* bubble — a human's own row — sitting there as
   * the most recent, which made the rule return `false` unconditionally for
   * every multi-bubble follow-up. See `handle-message.ts`'s
   * `processTurnForBatch` header for the shared root cause.
   */
  readonly recordedMessageIds: readonly string[];
}

export interface TriggerVerdict {
  readonly triggered: boolean;
  /** Which rule produced this verdict — always present once one fires, for
   * the same reason `relevance.ts`'s score is always logged: so a human can
   * actually see why (or why not) a given message got a reply. */
  readonly rule: string;
  readonly detail?: string;
}

/** A rule that has an opinion returns a verdict; a rule that doesn't apply
 * to this message at all returns `null` so the next rule gets a turn. */
export type TriggerRule = (ctx: TriggerEvalContext) => Promise<TriggerVerdict | null>;

/** Runs `rules` in order; the first non-null verdict wins. No rule producing
 * one at all is a real, expected outcome (most messages aren't for Anya),
 * not an error — it means "not triggered", same as today's plain
 * `isTriggered` check. */
export async function evaluateTriggers(
  rules: readonly TriggerRule[],
  ctx: TriggerEvalContext,
): Promise<TriggerVerdict> {
  for (const rule of rules) {
    const verdict = await rule(ctx);
    if (verdict !== null) return verdict;
  }
  return { triggered: false, rule: "none" };
}

/** The original hard trigger, wrapped as the first rule in every pipeline —
 * an explicit @mention or command always wins outright, at zero cost. */
export const mentionOrCommandRule: TriggerRule = async (ctx) => {
  if (isTriggered(ctx.message)) {
    return { triggered: true, rule: "mention_or_command" };
  }
  return null;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The name has to stand alone as a word, and `\b` is the wrong tool for it in
 * two independent ways.
 *
 * `\b` is defined over ASCII `[A-Za-z0-9_]` even under the `u` flag, so a
 * chapter whose character file names her in a non-Latin script (`アーニャ`)
 * would have had a rule that could never match anything — silently, since
 * "no message contained the name" and "the pattern is incapable of matching"
 * look identical from the outside. The lookarounds use Unicode property
 * escapes instead, so any script works.
 *
 * `\b` also treats `@`, `.` and `/` as boundaries, which made
 * `anya@example.com` and `anya.dev` count as someone saying her name — a
 * pasted email address or link opened a full session. Those are excluded
 * explicitly, while an ordinary sentence-ending period ("thanks anya.") still
 * matches, because only a period followed by a letter reads as part of a
 * hostname.
 */
export function createNameKeywordRule(
  name: string,
  cooldown: ChatCooldown,
  clock: Clock,
  /**
   * Decides whether a message that said her name is actually *addressed* to
   * her. Gate and logger travel together so the invariant is structural —
   * there is no way to hold a judge without somewhere to record its verdicts.
   * `null` falls back to the timer alone, which is what happens when no
   * cheap-model key is configured — a missing classifier must degrade to the
   * old behaviour, never to silence.
   *
   * The timer cannot answer this question. It let the first named message
   * through on merit it never assessed and muted the next one for five minutes
   * regardless of what it said; "anya can you check the venue" and "anya's been
   * really useful this week" are indistinguishable to a clock. So when a judge
   * is available the timer becomes a thin anti-flood floor and the judgement
   * decides.
   */
  judgement: { readonly gate: RelevanceGate; readonly log: Logger } | null = null,
): TriggerRule {
  // `@` is deliberately NOT in the lookbehind, though `.` and `/` still are.
  //
  // It used to be, on the reasoning that a real @mention is the tag rule's job.
  // That reasoning was right and the implementation was a dead zone: WhatsApp
  // only produces the mention entity `isMentioned` reads (`isTagMe`) when the
  // sender picks her from the autocomplete list. Someone who just *types*
  // "@anya" — no saved contact, or no tap on the suggestion — sends plain text
  // with no entity, so the tag rule saw nothing and this rule refused because of
  // the `@`. Six hours of production logs contained zero tag-rule fires and
  // thirteen name-keyword suppressions: the single phrasing people most expect
  // to work was the one that reliably did not.
  //
  // Double-firing is structurally impossible, not merely unlikely:
  // `mentionOrCommandRule` is the FIRST element of the composed pipeline, so a
  // genuine mention is answered and returns before this rule is consulted.
  //
  // `.` and `/` stay, and the `(?!\.\p{L})` lookahead stays, because those are
  // what keep "someone@anya.com" and "example.com/anya" from reading as being
  // addressed to her.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_./])${escapeRegExp(name)}(?![\\p{L}\\p{N}_@]|\\.\\p{L})`,
    "iu",
  );
  return async (ctx) => {
    if (ctx.message.text === null || !pattern.test(ctx.message.text)) {
      return null;
    }
    // A definitive `{triggered: false}` rather than `null`: the rule *did*
    // apply — she was named — it just declines this time. Falling through to
    // the paid classifier here would be the worst of both, spending money to
    // re-decide a message this rule already matched.
    if (judgement === null) {
      if (cooldown.isBlocked(clock, ctx.message.chatId)) {
        return { triggered: false, rule: "name_keyword", detail: "on cooldown" };
      }
      cooldown.start(clock, ctx.message.chatId);
      return { triggered: true, rule: "name_keyword" };
    }

    // Free pre-filter before spending anything, mirroring what
    // `createReplyToAnyaRule` already does: if somebody else was explicitly
    // tagged, that is a stronger and already-computed signal of who is being
    // addressed than her name appearing in the text. `mentionOrCommandRule` is
    // first in the pipeline, so reaching here means she was *not* tagged — any
    // mention present therefore belongs to someone else.
    //
    // `return null` rather than a definitive decline, so later rules may still
    // consider the message. It does mean "@Rahul anya what do you think" is not
    // answered by this rule; that is the accepted cost of preferring an explicit
    // tag over a name in prose.
    if (ctx.message.mentionedJids.length > 0) {
      return null;
    }

    // The gate owns the floor cooldown and the threshold comparison — reused
    // rather than reimplemented.
    //
    // Its hold-before-await is NOT what protects a burst here, contrary to what
    // this comment used to claim: `handle-message.ts` already wraps the whole
    // evaluation in `messageQueue.enqueue(chatId, ...)`, so two evaluations for
    // one chat cannot overlap and `inFlight` is unreachable from this path. The
    // real consequence of that serialisation is the opposite worry — see the
    // note on cost and latency in the composer below.
    const verdict = await judgement.gate.evaluate(
      clock,
      judgement.log,
      ctx.message.chatId,
      ctx.message.text,
    );
    return {
      triggered: verdict.triggered,
      rule: "name_keyword",
      detail: verdict.score === null ? verdict.reason : `${verdict.reason} (${verdict.score})`,
    };
  };
}

/**
 * The free, DB-backed continuation rule: if the last message in this chat
 * was Anya replying to *this exact sender*, and nobody else has spoken
 * since, their next message counts as continuing that exchange — ordinary
 * back-and-forth, not a fresh, unprompted interjection.
 *
 * Deliberately **bypasses the shared `ChatCooldown` entirely**, unlike every
 * other soft rule in this pipeline. The cooldown's purpose is rate-limiting
 * *unprompted* interjections into a conversation nobody invited Anya into;
 * this rule only ever fires for the one sender she just replied to,
 * continuing a conversation she's already in. It's self-limiting by
 * construction: it can only keep firing across an unbroken chain of (Anya
 * reply → that sender's next message) pairs, only within `windowMinutes` of
 * her last reply, and only while chat volume stays under the same volume
 * cap the relevance rule already uses — reused, not duplicated. This
 * safety property depends entirely on `isContinuationOfAnyaReply`'s own
 * `sourceVendor` check (found in review, Greptile P1, 2026-08-15) —
 * `tools/automations/`'s `post_to_group` writes an outbound row through the
 * same `recordOutboundMessage` a real reply uses, and without excluding
 * `sourceVendor: "automation"` there, a scheduled automation firing right
 * after some unrelated person's message would read as "Anya just replied to
 * them," letting that person's next unaddressed message bypass the cooldown
 * for a conversation that never happened.
 *
 * Must run **before** `createNameKeywordRule` in the composed pipeline
 * (`buildGroupTriggerSetup`) — that rule returns a *definitive*
 * `{triggered: false, detail: "on cooldown"}` when the text says her name
 * but its own cooldown is open (no longer the shared one — see
 * `buildGroupTriggerSetup`), and `evaluateTriggers` stops at the first
 * non-null verdict. Running this rule first sidesteps that entirely, since
 * it never consults the shared cooldown at all.
 *
 * Returns `null` (not a definitive decline) whenever it doesn't apply — over
 * the volume cap, no recorded message id to exclude, or the DB says this
 * isn't actually a continuation — so a rule appended after this one still
 * gets a chance, same "doesn't apply" convention `createRelevanceClassifierRule`
 * already follows for its own volume cap.
 */
export function createSameSenderContinuationRule(deps: {
  db: Db;
  windowMinutes: number;
  volumeThreshold: number;
  clock: Clock;
  log: Logger;
  /** Overridable for tests only — defaults to the real, Postgres-backed
   * `isContinuationOfAnyaReply`. Same reasoning `relevance.ts`'s own
   * `classify` seam exists: the volume-cap/window logic here is pure and
   * worth testing without a live database (this repo's own convention —
   * `repository.live.test.ts`'s header notes there is no DB-mocking
   * convention to fall back on instead). */
  checkContinuation?: (
    db: Db,
    chatId: Jid,
    senderJid: Jid,
    since: Date,
    excludeMessageIds: readonly string[],
  ) => Promise<boolean>;
}): TriggerRule {
  const checkContinuation = deps.checkContinuation ?? isContinuationOfAnyaReply;

  return async (ctx) => {
    if (ctx.recentMessageCount > deps.volumeThreshold) {
      deps.log.debug(
        {
          chatId: ctx.message.chatId,
          recentMessageCount: ctx.recentMessageCount,
          volumeThreshold: deps.volumeThreshold,
        },
        "agent: same-sender continuation rule skipped — chat volume over threshold",
      );
      return null;
    }

    const since = new Date(deps.clock().getTime() - deps.windowMinutes * 60_000);
    const isContinuation = await checkContinuation(
      deps.db,
      ctx.message.chatId,
      ctx.message.senderJid,
      since,
      ctx.recordedMessageIds,
    );
    if (!isContinuation) return null;

    return { triggered: true, rule: "same_sender_continuation" };
  };
}

/**
 * The classifier-judged rule for a WhatsApp reply-quote to one of Anya's own
 * messages — a strong signal, not proof (`reply-directedness.ts`'s own
 * header comment has the full "Rahul, that's still wrong" reasoning).
 *
 * **This rule does consult and hold the shared `ChatCooldown`** — unlike
 * `createSameSenderContinuationRule` above, a reply-quote isn't necessarily
 * part of an already-active exchange (someone could reply-quote a
 * months-old message out of the blue), so it needs the same anti-spam
 * backstop name-keyword and relevance already share.
 *
 * Free pre-filter, no classifier call spent: if the message @-mentions any
 * JID other than Anya's own, someone was explicitly tagged, which is a
 * stronger and already-computed signal of the real addressee than the
 * reply-quote is of Anya — skip outright.
 *
 * Returns `null` whenever it doesn't apply at all (no `repliedTo` capability,
 * not actually a reply, replies to a human rather than Anya, an explicit
 * other mention, or the quoted message had no text to judge directedness
 * against) or when the classifier itself doesn't trigger (whether from
 * cooldown or a low score) — same "doesn't apply, let the next rule try"
 * convention every other soft rule in this file follows.
 *
 * **Verifies authorship against `messages`, never trusts `replied.isFromMe`
 * directly — plan 0007 scenario 19, fixed 2026-08-23.** `repliedTo()`'s
 * `isFromMe`/`text` are the resolving transport's own claim, and on a
 * message-store miss (the common case here) that claim comes straight from
 * the quoting message's wire payload, which its sender fully controls — see
 * `RepliedToMessage`'s header note. This is exactly the authentication this
 * rule relies on for its trigger, so it goes through
 * `resolveGenuineReplyAuthorship` (`transport/repository.ts`) instead, which
 * answers from this codebase's own recorded `messages` row for the quoted
 * message's real key. No matching row (an unrecorded target, a `quoteKey`
 * the adapter couldn't produce, or a genuinely fabricated one) resolves to
 * `null` — treated the same as "not a reply to Anya," never as "fall back
 * to the wire's claim."
 */
export function createReplyToAnyaRule(deps: {
  db: Db;
  gate: ReplyDirectednessGate;
  clock: Clock;
  log: Logger;
  /** Overridable for tests only — defaults to the real, Postgres-backed
   * `resolveGenuineReplyAuthorship`. Same seam `checkContinuation` above
   * already uses for the identical reason. */
  resolveGenuineAuthorship?: (
    db: Db,
    chatId: Jid,
    quoteKey: InboundMessageKey,
  ) => Promise<{ isFromMe: boolean; text: string | null } | null>;
}): TriggerRule {
  const resolveGenuineAuthorship = deps.resolveGenuineAuthorship ?? resolveGenuineReplyAuthorship;

  return async (ctx) => {
    const { message } = ctx;
    if (message.repliedTo === null || message.text === null) return null;

    // `isMentioned`, not a JID comparison. This read
    // `mentionedJids.some((jid) => jid !== ANYA_CONTACT_JID)`, and
    // ANYA_CONTACT_JID is the *synthetic* "anya@s.whatsapp.net" that
    // `recordOutboundMessage` writes — it never appears in inbound
    // `mentionedJids`, which `normalise.ts` fills with real WhatsApp JIDs. So
    // the predicate was true whenever anyone at all was tagged, including a
    // genuine tag of Anya, and this rule skipped exactly the case it was
    // written to serve. `isMentioned` is the field that actually means "was
    // Anya tagged" (transport/types.ts).
    if (message.mentionedJids.length > 0 && !message.isMentioned) {
      deps.log.debug(
        { chatId: message.chatId },
        "agent: reply-to-Anya rule skipped — another person was explicitly @-mentioned",
      );
      return null;
    }

    const replied = await message.repliedTo();
    if (replied === null || replied.quoteKey === null) return null;

    const genuine = await resolveGenuineAuthorship(deps.db, message.chatId, replied.quoteKey);
    if (genuine === null || !genuine.isFromMe) return null;
    if (genuine.text === null) return null;

    const evaluation = await deps.gate.evaluate(deps.clock, deps.log, message.chatId, {
      replyText: message.text,
      anyaMessageText: genuine.text,
    });
    deps.log.debug(
      {
        chatId: message.chatId,
        score: evaluation.score,
        reason: evaluation.reason,
        triggered: evaluation.triggered,
      },
      "agent: reply-to-Anya rule evaluated",
    );
    if (evaluation.triggered) {
      return {
        triggered: true,
        rule: "reply_to_anya",
        detail: evaluation.reason,
      };
    }
    return null;
  };
}

/**
 * The paid rule: `relevance.ts`'s classifier, gated by a message-volume cap
 * on top of its own per-chat cooldown — the cost control asked for
 * directly: an intensely busy chat skips the classifier call entirely
 * rather than running it on every message that clears the earlier free
 * rules, even though each individual message might score above threshold.
 *
 * Returns `null` (not a definitive `{triggered: false}`) when it doesn't
 * apply — over the volume cap, or no text to score — so a rule appended
 * after this one in the list still gets a chance, keeping the pipeline
 * genuinely extensible rather than this always being a hard stop.
 */
export function createRelevanceClassifierRule(deps: {
  gate: RelevanceGate;
  volumeThreshold: number;
  clock: Clock;
  log: Logger;
}): TriggerRule {
  return async (ctx) => {
    if (ctx.message.text === null) return null;
    if (ctx.recentMessageCount > deps.volumeThreshold) {
      deps.log.debug(
        {
          chatId: ctx.message.chatId,
          recentMessageCount: ctx.recentMessageCount,
          volumeThreshold: deps.volumeThreshold,
        },
        "agent: relevance classifier rule skipped — chat volume over threshold",
      );
      return null;
    }

    const evaluation = await deps.gate.evaluate(
      deps.clock,
      deps.log,
      ctx.message.chatId,
      ctx.message.text,
    );
    deps.log.debug(
      {
        chatId: ctx.message.chatId,
        score: evaluation.score,
        reason: evaluation.reason,
        triggered: evaluation.triggered,
      },
      "agent: relevance classifier rule evaluated",
    );
    if (evaluation.triggered) {
      return {
        triggered: true,
        rule: "relevance_classifier",
        detail: evaluation.reason,
      };
    }
    return null;
  };
}

export interface GroupTriggerSetup {
  readonly rules: readonly TriggerRule[];
  readonly volumeTracker: MessageVolumeTracker;
}

/**
 * The one place a deployment's actual rule list gets assembled from config
 * — shared by `src/index.ts` and `scripts/mock-whatsapp.ts` so they can
 * never drift into two different rule lists for the same config (the same
 * reasoning as `identity/seed-profile.ts`'s `seedOrganizationProfile` being
 * shared rather than hand-copied). `mentionOrCommandRule` always leads;
 * everything else is opt-in per `config.relevance`.
 */
export async function buildGroupTriggerSetup(
  config: Config,
  deps: {
    clock: Clock;
    log: Logger;
    db: Db;
    /** The boot probe's verdict on the cheap model. Optional so the mock and
     * tests can omit it, and treated as "not ready" when absent — the
     * name-mention judge fails OPEN, so an unverified key must not build one. */
    classifierReadiness?: ClassifierReadiness;
  },
): Promise<GroupTriggerSetup> {
  const rules: TriggerRule[] = [mentionOrCommandRule];

  // Two cooldowns, not one, and the split is the point.
  //
  // `cooldown` rate-limits *speculative* interjection — the classifier judging
  // that a message might concern her. Five minutes is a fair bar for a guess.
  //
  // `nameCooldown` covers being named outright, which is not a guess. Sharing
  // one timer meant a chat that said "anya" twice in five minutes got one
  // answer; production logs showed thirteen such suppressions in six hours.
  // Short rather than absent, because a chat *discussing* her repeats her name
  // and every fire is a priced turn.
  const cooldown = createChatCooldown(config.relevance.cooldownMinutes * 60_000);
  const nameCooldown = createChatCooldown(config.relevance.nameKeywordCooldownSeconds * 1_000);

  // Must precede `createNameKeywordRule` below — see
  // `createSameSenderContinuationRule`'s own doc comment for why the
  // ordering is load-bearing, not arbitrary.
  if (config.continuation.enabled && config.continuation.sameSenderEnabled) {
    rules.push(
      createSameSenderContinuationRule({
        db: deps.db,
        windowMinutes: config.continuation.sameSenderWindowMinutes,
        volumeThreshold: config.relevance.volumeThreshold,
        clock: deps.clock,
        log: deps.log,
      }),
    );
  }

  if (config.relevance.nameKeywordEnabled) {
    // Her name comes from the character file that owns her identity, not a
    // literal here — the two could drift, and a renamed persona whose trigger
    // still watched for "anya" would fail silently.
    const persona = await loadPersona();
    // The judge needs the cheap-model key. Without it the rule keeps working on
    // the timer alone: a deployment with no OPENAI_API_KEY should lose the
    // judgement, not the trigger.
    // A non-empty key is not the same as a working one. `classifyNameMention`
    // fails open on purpose, so a revoked or unfunded key would answer every
    // message containing her name for the whole life of the process — the exact
    // runaway the cooldown floor is too short to bound. The boot probe already
    // distinguishes these; this is the consumer that has to care.
    const cheapModelUsable = deps.classifierReadiness?.kind === "ready";
    const nameJudge =
      config.model.openaiApiKey && cheapModelUsable
        ? createRelevanceGate({
            apiKey: config.model.openaiApiKey,
            model: config.model.cheap,
            thresholdScore: config.relevance.nameKeywordThreshold,
            cooldown: nameCooldown,
            classify: classifyNameMention,
          })
        : null;
    if (nameJudge === null) {
      deps.log.warn(
        { readiness: deps.classifierReadiness?.kind ?? "unchecked" },
        "agent: the cheap model is not usable — the name-keyword rule falls back to the " +
          "cooldown alone rather than judging whether she was actually addressed",
      );
    }
    rules.push(
      createNameKeywordRule(
        persona.name,
        nameCooldown,
        deps.clock,
        nameJudge === null ? null : { gate: nameJudge, log: deps.log },
      ),
    );
  }

  if (config.continuation.enabled && config.continuation.replyToAnyaEnabled) {
    if (!config.model.openaiApiKey) {
      deps.log.warn(
        {},
        "agent: ANYA_CONTINUATION_REPLY_TO_ANYA_ENABLED is true but OPENAI_API_KEY " +
          "is not set — the classifier rule calls OpenAI directly — skipping this rule",
      );
    } else {
      const gate = createReplyDirectednessGate({
        apiKey: config.model.openaiApiKey,
        model: config.model.cheap,
        thresholdScore: config.continuation.replyToAnyaThreshold,
        cooldown,
      });
      rules.push(createReplyToAnyaRule({ db: deps.db, gate, clock: deps.clock, log: deps.log }));
    }
  }

  if (config.relevance.enabled) {
    if (!config.model.openaiApiKey) {
      deps.log.warn(
        {},
        "agent: ANYA_RELEVANCE_ENABLED is true but OPENAI_API_KEY is not set — " +
          "the classifier rule calls OpenAI directly (unlike the main " +
          "session, it has no claude-CLI fallback) — skipping this rule",
      );
    } else {
      const gate = createRelevanceGate({
        apiKey: config.model.openaiApiKey,
        model: config.model.cheap,
        thresholdScore: config.relevance.threshold,
        cooldown,
      });
      rules.push(
        createRelevanceClassifierRule({
          gate,
          volumeThreshold: config.relevance.volumeThreshold,
          clock: deps.clock,
          log: deps.log,
        }),
      );
    }
  }

  const volumeTracker = createMessageVolumeTracker(config.relevance.volumeWindowMinutes * 60_000);

  return { rules, volumeTracker };
}
