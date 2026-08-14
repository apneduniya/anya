/**
 * Shared "call a cheap OpenAI model, get back a schema-validated object"
 * helper — the OpenAI counterpart to every call site here that used to build
 * its own `new Anthropic({apiKey}).messages.parse({..., output_config: {
 * format: zodOutputFormat(schema) }})`.
 *
 * Uses `fetch` against OpenAI's Chat Completions endpoint, not the `openai`
 * package — same reasoning as `embeddings/openai/index.ts` and
 * `voice/openai/index.ts` ("one POST does not justify a dependency"), now
 * extended to structured/classification calls so this codebase still has
 * exactly one pattern for talking to OpenAI, not two.
 *
 * Chat Completions (`/v1/chat/completions`) rather than the newer Responses
 * API (`/v1/responses`): OpenAI's own docs confirm Structured Outputs is
 * supported on both, but only Chat Completions' request/response shape
 * (`messages`, `response_format.json_schema`, `choices[0].message`) could be
 * verified precisely against current documentation at the time this was
 * written (2026-08-15) — the Responses API's exact field names could not be.
 * A disclosed, deliberate choice for the one that was actually confirmed,
 * matching this file's neighbours' own "verify, don't guess" convention.
 *
 * `max_completion_tokens`, not the deprecated `max_tokens` — OpenAI
 * deprecated `max_tokens` on Chat Completions in September 2024 in favor of
 * this name; `max_tokens` still auto-converts on most models but is not
 * guaranteed forward-compatible, so the current name is used directly.
 *
 * The JSON Schema OpenAI's `response_format` needs is generated from the
 * same zod schema each call site already defines, via Zod 4's built-in
 * `z.toJSONSchema` — no new dependency (`zod-to-json-schema` or similar)
 * needed for this, matching this file's own "don't add a dependency without
 * a reason" posture.
 */
import { z } from "zod";
import type { ErrorContext } from "./errors.js";
import {
  toOpenAiVendorErrorFromNetworkFailure,
  toOpenAiVendorErrorFromResponse,
} from "./openai-errors.js";

const ENDPOINT = "https://api.openai.com/v1/chat/completions";

/** A classifier call is a single small round trip on the reply-blocking path
 * (confirmation, relevance) or the not-latency-sensitive extraction path
 * (memory) — either way, a hang here must not hang forever. Matches
 * `embeddings/openai/index.ts`'s reasoning, sized up slightly for a
 * multi-field structured completion rather than one embedding vector. */
const TIMEOUT_MS = 15_000;

export type ClassifierOutcome<T> =
  | { readonly kind: "ok"; readonly parsed: T }
  /** Hit `max_completion_tokens` before finishing — the schema may be
   * satisfied but the content is a guess never to be trusted, same posture
   * as Anthropic's `stop_reason === "max_tokens"` check this replaces. */
  | { readonly kind: "truncated" }
  /** The model declined to answer at all (Structured Outputs' `refusal`
   * field) — has no Anthropic equivalent in the code this replaces, but the
   * safe handling is identical: treat as no usable output. */
  | { readonly kind: "refused" }
  /** The response didn't parse as JSON, or didn't match the schema, despite
   * strict mode — should not happen given `strict: true`, but the response
   * is untrusted third-party input regardless (AGENTS.md, code style) and is
   * validated rather than cast either way. */
  | { readonly kind: "unparseable" };

export interface ClassifierCallArgs<T> {
  readonly systemPrompt: string;
  /** Passed through `JSON.stringify` — every existing call site already
   * JSON-envelopes its user content itself, so this takes the already-plain
   * object/string form, matching that convention rather than introducing a
   * second one. */
  readonly userContent: unknown;
  readonly schema: z.ZodType<T>;
  /** OpenAI requires a schema name; must be a stable identifier, not
   * free text. */
  readonly schemaName: string;
  readonly maxOutputTokens: number;
}

const chatCompletionSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string(),
        message: z.object({
          content: z.string().nullable(),
          refusal: z.string().nullable().optional(),
        }),
      }),
    )
    .min(1),
});

/**
 * Throws a `VendorError` (`vendor: "openai"`) for a network- or HTTP-level
 * failure — the caller's own `catch` decides what to log and what to fall
 * back to, exactly as it did around the old `client.messages.parse(...)`
 * call. Returns a `ClassifierOutcome` for every case that *did* get a
 * response, including the "technically succeeded but unusable" ones.
 */
export async function callOpenAiClassifier<T>(
  config: { readonly apiKey: string; readonly model: string },
  args: ClassifierCallArgs<T>,
  context: ErrorContext,
): Promise<ClassifierOutcome<T>> {
  const jsonSchema = z.toJSONSchema(args.schema);

  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        max_completion_tokens: args.maxOutputTokens,
        messages: [
          { role: "system", content: args.systemPrompt },
          { role: "user", content: JSON.stringify(args.userContent) },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: args.schemaName,
            strict: true,
            schema: jsonSchema,
          },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    throw toOpenAiVendorErrorFromNetworkFailure(cause, context);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    throw toOpenAiVendorErrorFromResponse(response.status, body, context);
  }

  const parsedResponse = chatCompletionSchema.safeParse(body);
  const choice = parsedResponse.success
    ? parsedResponse.data.choices[0]
    : undefined;
  if (!choice) return { kind: "unparseable" };
  if (choice.finish_reason === "length") return { kind: "truncated" };
  if (choice.message.refusal) return { kind: "refused" };
  if (choice.message.content === null) return { kind: "unparseable" };

  let candidate: unknown;
  try {
    candidate = JSON.parse(choice.message.content);
  } catch {
    return { kind: "unparseable" };
  }

  const parsed = args.schema.safeParse(candidate);
  if (!parsed.success) return { kind: "unparseable" };
  return { kind: "ok", parsed: parsed.data };
}

/**
 * The cheapest possible real call — one output token, no schema — to learn
 * whether a credential can transact at all, not to get an answer. Shares
 * this file's endpoint/error handling rather than `classifier-readiness.ts`
 * making its own second `fetch` to the same URL: `embeddings/boundary.
 * test.ts`'s architectural guard holds every OpenAI port to exactly one
 * file that may reach the vendor's endpoint, and this is that one file for
 * the classifier port.
 *
 * Bounded by the same `TIMEOUT_MS` as `callOpenAiClassifier` — this matters
 * more here than there: `src/index.ts`'s `main()` awaits
 * `checkClassifierReadiness` (which calls this) before opening the database
 * connection or starting the transport, so a hang here with no timeout would
 * have blocked Anya's entire boot indefinitely on a connection that accepts
 * the request but never responds, not just degraded the classifiers this
 * check is meant to fail open on (caught in code review, 2026-08-15 — an
 * earlier version of this function omitted the `signal`).
 */
export async function probeOpenAiClassifier(
  config: { readonly apiKey: string; readonly model: string },
  context: ErrorContext,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        max_completion_tokens: 1,
        messages: [{ role: "user", content: "ok" }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    throw toOpenAiVendorErrorFromNetworkFailure(cause, context);
  }

  if (!response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw toOpenAiVendorErrorFromResponse(response.status, body, context);
  }
}
