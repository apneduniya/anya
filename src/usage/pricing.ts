/**
 * Real, sourced per-token pricing for the two model calls that report only
 * raw token counts rather than a pre-computed dollar cost (plan 0005 Phase
 * 3) — the cheap-model (Haiku) classifiers (confirmation, relevance, memory
 * reranking) and OpenAI embeddings. The main turn's own cost never goes
 * through this file at all: `ResultEvent.usage.costUsd` already carries a
 * real, Claude-reported dollar figure (`vendor/rocky-proxy/core/src/usage
 * .ts`'s own doc comment — "Claude reports this") that this codebase reads
 * verbatim rather than recomputing.
 *
 * **Verified 2026-08-14 against primary sources, not recalled from
 * training data** — a real discrepancy was caught doing this the careful
 * way: cached/remembered pricing for Sonnet 5 said $3/$15 per million
 * tokens with a "$2/$10 introductory rate through 2026-08-31." The live
 * `platform.claude.com/docs/en/about-claude/pricing` page states the $2/$10
 * rate is now permanent — the scheduled increase will not happen. Using the
 * remembered figure would have silently overbilled every Sonnet 5 call by
 * 50% the moment "introductory" was assumed to have expired.
 *
 * AGENTS.md's own guardrail applies directly: "do not invent platform
 * facts... if a needed fact is not there, verify it and add it with a
 * source rather than asserting it." These numbers will drift — re-verify
 * against the source URLs below before trusting them for a real cost
 * decision made long after 2026-08-14.
 */

export interface TokenRates {
  /** USD per million input tokens. */
  readonly inputPerMTok: number;
  /** USD per million output tokens. */
  readonly outputPerMTok: number;
  /** USD per million cache-read (cache-hit) tokens, when applicable. */
  readonly cacheReadPerMTok?: number;
}

/** Source: platform.claude.com/docs/en/about-claude/pricing, verified 2026-08-14. */
export const CLAUDE_HAIKU_4_5_RATES: TokenRates = {
  inputPerMTok: 1.0,
  outputPerMTok: 5.0,
  cacheReadPerMTok: 0.1,
};

/** Source: platform.claude.com/docs/en/about-claude/pricing, verified 2026-08-14. */
export const CLAUDE_SONNET_5_RATES: TokenRates = {
  inputPerMTok: 2.0,
  outputPerMTok: 10.0,
  cacheReadPerMTok: 0.2,
};

/**
 * `agent/classifier-readiness.ts`'s cheap-classifier model, 2026-08-15 —
 * switched from Haiku 4.5 when the Anthropic account behind
 * `ANTHROPIC_API_KEY` could not take payment. Source:
 * developers.openai.com/api/docs/pricing, verified directly (not a
 * third-party aggregator) 2026-08-15. Not yet wired into any `recordUsage`
 * call site — same disclosed, pre-existing gap `CLAUDE_HAIKU_4_5_RATES` above
 * already had; this only adds the rate for when that gets built.
 */
export const OPENAI_GPT_4_1_MINI_RATES: TokenRates = {
  inputPerMTok: 0.4,
  outputPerMTok: 1.6,
  cacheReadPerMTok: 0.1,
};

/** Source: developers.openai.com/api/docs/pricing (text-embedding-3-small),
 * verified 2026-08-14. Embeddings only, never inference — ADR 0014. */
export const OPENAI_EMBEDDING_SMALL_RATE_PER_MTOK = 0.02;

export interface TokenUsageForCost {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
}

/** Computes a real dollar cost from real token counts and a real, sourced
 * rate — never an estimate or a flat per-call guess. Cache-write tokens are
 * deliberately not billed here: none of this codebase's cheap-model call
 * sites currently report a cache-write count separately from input tokens,
 * so there is nothing to bill at that rate yet rather than a number
 * invented to fill the gap. */
export function computeTokenCostUsd(
  usage: TokenUsageForCost,
  rates: TokenRates,
): number {
  const inputCost = (usage.inputTokens / 1_000_000) * rates.inputPerMTok;
  const outputCost = (usage.outputTokens / 1_000_000) * rates.outputPerMTok;
  const cacheCost =
    rates.cacheReadPerMTok !== undefined && usage.cacheReadTokens
      ? (usage.cacheReadTokens / 1_000_000) * rates.cacheReadPerMTok
      : 0;
  return inputCost + outputCost + cacheCost;
}

export function computeEmbeddingCostUsd(totalTokens: number): number {
  return (totalTokens / 1_000_000) * OPENAI_EMBEDDING_SMALL_RATE_PER_MTOK;
}

/** Plan 0005 Phase 8 (voice-note transcription). `ratePerMinute` is passed in
 * rather than hardcoded here — `voice/openai/index.ts` owns which
 * transcription model is actually in use and its own sourced rate
 * (`WHISPER_1_RATE_PER_MINUTE_USD`), the same "the file that knows which
 * model is calling owns the rate" split `computeTokenCostUsd` already
 * follows for Haiku vs. Sonnet. `durationSeconds` must be the real figure
 * the provider's own response reported, never estimated from file size. */
export function computeTranscriptionCostUsd(
  durationSeconds: number,
  ratePerMinute: number,
): number {
  return (durationSeconds / 60) * ratePerMinute;
}
