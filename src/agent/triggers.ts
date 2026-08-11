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
import type { InboundMessage } from "../transport/types.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import { createChatCooldown, type ChatCooldown } from "./cooldown.js";
import {
  createMessageVolumeTracker,
  type MessageVolumeTracker,
} from "./message-volume.js";
import { loadPersona } from "./persona/index.js";
import { createRelevanceGate, type RelevanceGate } from "./relevance.js";

export interface TriggerEvalContext {
  readonly message: InboundMessage;
  /** How many messages this chat has had within the trailing volume window,
   * including this one (`message-volume.ts`) — available to any rule that
   * wants to reason about how busy the conversation currently is, not just
   * the relevance-classifier rule. */
  readonly recentMessageCount: number;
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
export type TriggerRule = (
  ctx: TriggerEvalContext,
) => Promise<TriggerVerdict | null>;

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
): TriggerRule {
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_@./])${escapeRegExp(name)}(?![\\p{L}\\p{N}_@]|\\.\\p{L})`,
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
    if (cooldown.isBlocked(clock, ctx.message.chatId)) {
      return {
        triggered: false,
        rule: "name_keyword",
        detail: "on cooldown",
      };
    }
    cooldown.start(clock, ctx.message.chatId);
    return { triggered: true, rule: "name_keyword" };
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
  deps: { clock: Clock; log: Logger },
): Promise<GroupTriggerSetup> {
  const rules: TriggerRule[] = [mentionOrCommandRule];

  // One cooldown, shared by every soft rule below — see `cooldown.ts`.
  const cooldown = createChatCooldown(
    config.relevance.cooldownMinutes * 60_000,
  );

  if (config.relevance.nameKeywordEnabled) {
    // Her name comes from the character file that owns her identity, not a
    // literal here — the two could drift, and a renamed persona whose trigger
    // still watched for "anya" would fail silently.
    const persona = await loadPersona();
    rules.push(createNameKeywordRule(persona.name, cooldown, deps.clock));
  }

  if (config.relevance.enabled) {
    if (!config.model.anthropicApiKey) {
      deps.log.warn(
        {},
        "agent: ANYA_RELEVANCE_ENABLED is true but ANTHROPIC_API_KEY is not set — " +
          "the classifier rule calls the Anthropic SDK directly (unlike the main " +
          "session, it has no claude-CLI fallback) — skipping this rule",
      );
    } else {
      const gate = createRelevanceGate({
        apiKey: config.model.anthropicApiKey,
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

  const volumeTracker = createMessageVolumeTracker(
    config.relevance.volumeWindowMinutes * 60_000,
  );

  return { rules, volumeTracker };
}
