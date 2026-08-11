/**
 * The soft trigger: a cheap-model relevance score for a group message that
 * did **not** @mention Anya or use a command prefix, deciding whether she
 * should respond anyway. Amends Core Architectural Rule #6 ("Anya only
 * opens an agent session on mention or command prefix") — see ADR 0013.
 *
 * Deliberately mirrors `confirmation.ts`'s classifier shape (`messages.parse`
 * + `zodOutputFormat`, fail-safe on any error) — same discipline, a
 * different question. The decision to actually open a session stays
 * deterministic code (`evaluate`'s threshold comparison), never the
 * classifier's own opinion — the classifier only ever produces a score,
 * same role a tool result plays; Core Rule #1 ("the model only writes the
 * words") is unaffected by this, since this classifier call happens
 * *before* any session exists and never itself replies to anyone.
 *
 * `RelevanceGate`'s cooldown state is in-memory, not DB-backed — acceptable
 * for ADR 0008's one-Anya-per-org, single-process deployment model; a
 * future multi-instance deployment would need this moved to a shared store
 * (flagged here rather than silently assumed away).
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { toVendorError } from "../lib/anthropic-errors.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";

const relevanceSchema = z.object({
  score: z.number().int().min(0).max(100),
  reason: z.string(),
});

const SYSTEM_PROMPT = `You are the relevance filter in front of a WhatsApp assistant named Anya, \
who helps run a GDG (Google Developer Group) chapter. You are shown one message from the \
chapter's group chat. The person did NOT @mention Anya or use a command. Decide how likely it is \
that Anya should respond anyway — because the message asks a direct question about tasks, \
events, roles, or deadlines that Anya could answer, or is clearly directed at the group expecting \
someone (possibly her) to reply with information she'd have. Score 0-100: 0 means purely social \
chat between people, a joke, or something with no informational ask at all; 100 means unmistakably \
a question or request Anya should answer even though nobody tagged her. Default low — most group \
messages are people talking to each other, not to her. Give a one-sentence reason either way.`;

export interface RelevanceClassifierConfig {
  readonly apiKey: string;
  readonly model: string;
}

export interface RelevanceScore {
  readonly score: number;
  readonly reason: string;
}

/**
 * One call per un-triggered group message that reaches this far (already
 * past the cooldown check in `RelevanceGate.evaluate`). Fails safe to a
 * score of 0 — a classifier failure must never *cause* an unwanted
 * proactive reply, same reasoning as `confirmation.ts`'s "unclear" fallback.
 */
export async function classifyRelevance(
  config: RelevanceClassifierConfig,
  deps: { log: Logger },
  messageText: string,
): Promise<RelevanceScore> {
  const client = new Anthropic({ apiKey: config.apiKey });

  let message;
  try {
    message = await client.messages.parse({
      model: config.model,
      max_tokens: 256,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: messageText }],
      output_config: { format: zodOutputFormat(relevanceSchema) },
    });
  } catch (cause) {
    deps.log.error(
      { err: toVendorError(cause, { event: "classifyRelevance" }) },
      "agent: relevance classifier call failed — treating as not relevant",
    );
    return { score: 0, reason: "classifier call failed" };
  }

  if (message.stop_reason === "max_tokens" || message.parsed_output === null) {
    deps.log.warn(
      { stopReason: message.stop_reason },
      "agent: relevance classifier returned an unusable response — treating as not relevant",
    );
    return { score: 0, reason: "unusable classifier response" };
  }

  return message.parsed_output;
}

export interface RelevanceGateConfig extends RelevanceClassifierConfig {
  /** 0-100. A message must score at or above this to soft-trigger a turn. */
  readonly thresholdScore: number;
  /** After a soft trigger fires in a chat, how long before another one can,
   * regardless of score — the anti-spam backstop the user explicitly asked
   * for ("we can have some sort of probability... independently"): a single
   * fast-moving conversation shouldn't make her reply to three messages in
   * a row just because each one scored above threshold on its own. */
  readonly cooldownMs: number;
  /** Overridable for tests only — defaults to the real, Anthropic-calling
   * `classifyRelevance`. Same reasoning `db`/`clock`/`log` are parameters
   * everywhere else in this repo: the cooldown/threshold logic below is
   * pure and worth testing without a real API key, matching how this
   * codebase already treats `confirmation.ts`'s classifier (untested in
   * isolation; only the state machine around it is). */
  readonly classify?: (
    config: RelevanceClassifierConfig,
    deps: { log: Logger },
    messageText: string,
  ) => Promise<RelevanceScore>;
}

export interface RelevanceEvaluation {
  readonly triggered: boolean;
  /** `null` only when skipped by cooldown — no classifier call was made, so
   * there is no score to report. Always a real number otherwise (0 on a
   * classifier failure, per `classifyRelevance`), so it's always visible
   * for tuning the threshold, matching what was asked: "so that I can know
   * whether she seems to respond to this message." */
  readonly score: number | null;
  readonly reason: string;
}

export interface RelevanceGate {
  evaluate(
    clock: Clock,
    log: Logger,
    chatId: string,
    messageText: string,
  ): Promise<RelevanceEvaluation>;
}

export function createRelevanceGate(
  config: RelevanceGateConfig,
): RelevanceGate {
  const cooldownUntil = new Map<string, number>();
  const classify = config.classify ?? classifyRelevance;

  return {
    async evaluate(clock, log, chatId, messageText) {
      const now = clock().getTime();
      const until = cooldownUntil.get(chatId);
      if (until !== undefined && now < until) {
        return { triggered: false, score: null, reason: "on cooldown" };
      }

      const { score, reason } = await classify(
        { apiKey: config.apiKey, model: config.model },
        { log },
        messageText,
      );
      const triggered = score >= config.thresholdScore;
      if (triggered) cooldownUntil.set(chatId, now + config.cooldownMs);
      return { triggered, score, reason };
    },
  };
}
