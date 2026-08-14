/**
 * Maps OpenAI REST failures onto the shared `VendorError` taxonomy
 * (agents/conventions/vendor-adapters.md rule 3) — the OpenAI counterpart to
 * `anthropic-errors.ts`.
 *
 * Classified from the raw `Response` (status + parsed JSON body), not from a
 * thrown SDK exception class: this codebase deliberately calls OpenAI via
 * `fetch` rather than the `openai` package everywhere else it talks to this
 * vendor (`embeddings/openai/index.ts`, `voice/openai/index.ts` — "one POST
 * does not justify a dependency"), so there is no `Anthropic.AuthenticationError`-
 * style typed exception to `instanceof`-check here.
 *
 * The billing case needs the same care Anthropic's mapping already documents:
 * OpenAI reports both a genuine rate limit AND an out-of-credits account as
 * HTTP 429 — indistinguishable by status code alone. The JSON body's
 * `error.type`/`error.code` is `"insufficient_quota"` for the billing case,
 * verified against OpenAI's own community-documented error shape
 * (developers.openai.com error reference), 2026-08-15. Treating that as a
 * plain rate limit would mark an unpayable account "retryable" and burn a
 * request per retry against a failure that cannot self-resolve — the exact
 * mistake `errors.ts`'s own `billing` variant exists to prevent.
 *
 * The error body itself is zod-validated (`openAiErrorBodySchema`), not cast
 * — a raw `as` assertion here was flagged in code review, 2026-08-15: this
 * codebase's own rule (AGENTS.md, code style — "never trust a third-party
 * API response shape... parse it") already governed the *success*-path body
 * in the neighbouring `openai-classifier.ts`, but was missed on this file's
 * error path. A response body that doesn't match OpenAI's own documented
 * `{error:{type,code,message}}` shape (a proxy or WAF's own error page,
 * say) now falls back to `undefined` through the same validated path real
 * data takes, rather than an unchecked cast silently trusting whatever
 * fields happen to be present — the concrete risk being a malformed 429
 * body misclassified as a plain rate limit instead of `billing`, or a
 * non-string `message` field leaking through as if it were one.
 */
import { z } from "zod";
import {
  VendorError,
  type ErrorContext,
  type VendorFailure,
} from "./errors.js";

const openAiErrorBodySchema = z.object({
  error: z
    .object({
      type: z.string().optional(),
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

type OpenAiErrorBody = z.infer<typeof openAiErrorBodySchema>;

function classify(
  status: number,
  body: OpenAiErrorBody | undefined,
): { failure: VendorFailure; retryable: boolean } {
  const type = body?.error?.type ?? "";
  const code = body?.error?.code ?? "";

  if (status === 401) return { failure: "unauthorized", retryable: false };
  if (status === 404) return { failure: "not_found", retryable: false };
  if (status === 429) {
    if (type === "insufficient_quota" || code === "insufficient_quota") {
      return { failure: "billing", retryable: false };
    }
    return { failure: "rate_limited", retryable: true };
  }
  if (status === 400 || status === 422) {
    return { failure: "schema_mismatch", retryable: false };
  }
  if (status >= 500) return { failure: "unavailable", retryable: true };
  return { failure: "unknown", retryable: false };
}

/** For an HTTP-level failure (a non-OK response). `body` is whatever the
 * response's JSON parsed to, or `undefined` if it didn't parse as JSON at
 * all — a status code is still classifiable without a body. */
export function toOpenAiVendorErrorFromResponse(
  status: number,
  body: unknown,
  context: ErrorContext,
): VendorError {
  const parsedResult = openAiErrorBodySchema.safeParse(body);
  const parsedBody = parsedResult.success ? parsedResult.data : undefined;
  const { failure, retryable } = classify(status, parsedBody);
  const message = parsedBody?.error?.message ?? `HTTP ${status}`;
  return new VendorError({
    vendor: "openai",
    failure,
    message,
    retryable,
    context: { ...context, status },
  });
}

/** For a network-level failure (fetch itself threw — DNS, timeout, connection
 * reset). Never billing/auth/schema by construction: those all require a
 * response that came back, which this path never got. */
export function toOpenAiVendorErrorFromNetworkFailure(
  cause: unknown,
  context: ErrorContext,
): VendorError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new VendorError({
    vendor: "openai",
    failure: "unavailable",
    message,
    retryable: true,
    context,
    cause,
  });
}
