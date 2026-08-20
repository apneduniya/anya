/**
 * The only place OpenAI is called (ADR 0014), and the only place its API
 * shape is allowed to exist — `.oxlintrc.json` enforces that the same way it
 * does for `zaileys` and `google-spreadsheet`.
 *
 * Uses `fetch` against the REST endpoint rather than the `openai` package: one
 * POST with three fields does not justify a dependency, and it keeps the
 * failure surface to something this file fully controls. The response is
 * parsed with zod rather than cast — never trust a third-party response shape
 * (AGENTS.md, code style).
 */
import { z } from "zod";
import type { Logger } from "../../lib/logger.js";
import { EMBEDDING_DIMENSIONS, type Embedder } from "../types.js";

const ENDPOINT = "https://api.openai.com/v1/embeddings";

/** ADR 0014: `text-embedding-3-small` at $0.02/1M tokens, truncated to 512
 * dimensions via the model's documented Matryoshka support. */
const MODEL = "text-embedding-3-small";

/** A recall must not hang on a slow third party. Recall degrades to full-text
 * plus trigram on timeout, which is the pre-embedding behaviour, so a slow
 * provider costs relevance rather than a reply. */
const TIMEOUT_MS = 5_000;

const responseSchema = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()) })).min(1),
});

export interface OpenAiEmbedderConfig {
  readonly apiKey: string;
}

export function createOpenAiEmbedder(
  config: OpenAiEmbedderConfig,
  deps: { readonly log: Logger },
): Embedder {
  return {
    async embed(text: string): Promise<readonly number[] | null> {
      if (config.apiKey.length === 0 || text.trim().length === 0) return null;

      try {
        const response = await fetch(ENDPOINT, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: MODEL,
            input: text,
            dimensions: EMBEDDING_DIMENSIONS,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        if (!response.ok) {
          deps.log.warn(
            { status: response.status },
            "embeddings: provider returned a non-OK status — continuing without a vector",
          );
          return null;
        }

        const parsed = responseSchema.safeParse(await response.json());
        if (!parsed.success) {
          deps.log.warn(
            { issues: parsed.error.issues.length },
            "embeddings: provider response did not match the expected shape",
          );
          return null;
        }

        const vector = parsed.data.data[0]?.embedding;
        // A wrong length would corrupt the column silently — pgvector rejects
        // a mismatched insert, so catching it here turns a failed write into a
        // degraded read, which is the behaviour ADR 0014 asks for.
        if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
          deps.log.warn(
            { got: vector?.length, want: EMBEDDING_DIMENSIONS },
            "embeddings: unexpected vector length — continuing without a vector",
          );
          return null;
        }
        deps.log.debug(
          { textLength: text.length },
          "embeddings: computed a vector",
        );
        return vector;
      } catch (err: unknown) {
        deps.log.warn(
          { err },
          "embeddings: call failed — recall continues on full-text and trigram only",
        );
        return null;
      }
    },
  };
}
