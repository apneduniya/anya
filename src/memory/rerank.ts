/**
 * The rerank pass: a cheap-model judge over rows that only *similarity* found.
 *
 * Why this exists, stated as the measured problem rather than a general worry.
 * Vector retrieval has no notion of aboutness — it scores topical proximity, so
 * two rows on the same subject about **different people** sit close together.
 * A query like "what can't Priya eat" is nearly as close to "Rahul is allergic
 * to peanuts" as to Priya's own row, and no threshold separates them because
 * the distance genuinely is similar. Labelling such a row `similar` (the
 * previous fix) helps, but it still leaves a plausible wrong record in front of
 * the model and relies on it to decline.
 *
 * So: judge them. One cheap call decides which similarity-only candidates
 * actually answer the question, and the rest are dropped before the model ever
 * sees them.
 *
 * **Only `similar` rows are judged, never `exact` ones.** A row whose own words
 * appear in the query needs no adjudication, and sending it would pay for a
 * verdict already known. In the common case — a keyword hit, or nothing found —
 * this makes zero calls and costs nothing.
 *
 * Fails **open**, unlike the confirmation gate which fails closed. The two are
 * different risks: a confirmation failing open would perform an unapproved
 * write, whereas this failing open merely leaves a row labelled `similar` in
 * context, exactly as it was before reranking existed. Losing recall to an API
 * blip would be a worse outcome than showing a weak match with its warning
 * intact.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { toVendorError } from "../lib/anthropic-errors.js";
import type { Logger } from "../lib/logger.js";
import type { MemoryRow } from "./types.js";

/**
 * Bounded so a pathological recall cannot turn into a large prompt. `RECALL_LIMIT`
 * is 15, so this only ever truncates when nearly every row was similarity-only —
 * itself a sign the query matched nothing well.
 */
const MAX_JUDGED = 10;

const verdictSchema = z.object({
  /** Ids of records that genuinely answer the question. Anything omitted is
   * dropped, so an empty array is a valid and common answer. */
  answering: z.array(z.string()),
});

const SYSTEM_PROMPT = `You decide which remembered records actually answer a question. You are a \
filter, not an assistant — you never answer the question yourself.

You are given a question and a list of records. Return the ids of the records that answer what was \
asked.

EXCLUDE a record when:
- It is about a DIFFERENT PERSON than the question asks about, even if the topic matches exactly. \
"What can't Priya eat" is not answered by a record about Rahul's allergy.
- It is about a CLEARLY DIFFERENT topic. "Who is handling food" is not answered by a record about \
someone's own dietary preference.

INCLUDE a record when it answers the question, including when the wording differs completely. \
Different words for the same thing still count: "who is sorting the location" IS answered by a \
record about handling the venue booking; "how much are tickets" IS answered by a record about \
ticket price. Do not require the question's words to appear.

Judge the SUBJECT and the TOPIC, not the phrasing. If a record is on the right topic and about the \
right person or role, include it.`;

export interface RerankConfig {
  readonly apiKey: string;
  readonly model: string;
}

export interface RerankResult {
  readonly rows: readonly MemoryRow[];
  /** How many similarity-only rows the judge rejected. Surfaced so callers can
   * log it — a high rate means the cosine threshold is too loose. */
  readonly rejected: number;
  /** True when the judge could not run (no key, API failure). Rows are then
   * returned unchanged, and the caller should know the filter did not apply. */
  readonly degraded: boolean;
}

export async function rerankSimilarMatches(
  config: RerankConfig,
  deps: { readonly log: Logger },
  question: string,
  rows: readonly MemoryRow[],
): Promise<RerankResult> {
  const exact = rows.filter((r) => r.matchStrength !== "similar");
  const similar = rows.filter((r) => r.matchStrength === "similar");

  if (similar.length === 0 || question.trim().length === 0) {
    return { rows, rejected: 0, degraded: false };
  }
  if (config.apiKey.length === 0) {
    return { rows, rejected: 0, degraded: true };
  }

  const judged = similar.slice(0, MAX_JUDGED);
  const unjudged = similar.slice(MAX_JUDGED);

  try {
    const message = await new Anthropic({
      apiKey: config.apiKey,
    }).messages.parse({
      model: config.model,
      max_tokens: 512,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          // JSON-enveloped as data, matching `relevance.ts`: a bare user turn
          // built from a group message is steerable by whoever wrote it.
          content: JSON.stringify({
            question,
            records: judged.map((r) => ({ id: r.id, content: r.content })),
          }),
        },
      ],
      output_config: { format: zodOutputFormat(verdictSchema) },
    });

    if (
      message.stop_reason === "max_tokens" ||
      message.parsed_output === null
    ) {
      deps.log.warn(
        { stopReason: message.stop_reason },
        "memory: rerank returned an unusable response — keeping similar matches unfiltered",
      );
      return { rows, rejected: 0, degraded: true };
    }

    // Only ids actually shown are honoured — a hallucinated id must not
    // resurrect a row, the same posture `insertMemory` takes on `supersedesId`.
    const shown = new Set(judged.map((r) => r.id));
    const kept = new Set(
      message.parsed_output.answering.filter((id) => shown.has(id)),
    );

    const survivors = judged.filter((r) => kept.has(r.id));
    return {
      rows: [...exact, ...survivors, ...unjudged],
      rejected: judged.length - survivors.length,
      degraded: false,
    };
  } catch (cause) {
    deps.log.warn(
      { err: toVendorError(cause, { event: "rerankSimilarMatches" }) },
      "memory: rerank call failed — keeping similar matches unfiltered",
    );
    return { rows, rejected: 0, degraded: true };
  }
}
