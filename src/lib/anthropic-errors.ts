/**
 * Maps Anthropic SDK failures onto the shared `VendorError` taxonomy
 * (agents/conventions/vendor-adapters.md rule 3). Unlike the Google Sheets
 * adapter, the SDK exports real, documented error classes
 * (`AuthenticationError extends APIError<401>`, `RateLimitError extends
 * APIError<429>`) — `instanceof` checks here, not duck-typing.
 *
 * Shared across every place this codebase calls the Anthropic API directly
 * (`src/directory/llm/`'s domain/role matching, `src/agent/confirmation.ts`'s
 * write-confirmation classifier) — this mapping is generic to the vendor,
 * not specific to either feature, so it lives in `lib/` rather than being
 * duplicated per caller.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  VendorError,
  type ErrorContext,
  type VendorFailure,
} from "./errors.js";

function classify(cause: unknown): {
  failure: VendorFailure;
  retryable: boolean;
} {
  if (cause instanceof Anthropic.AuthenticationError) {
    return { failure: "unauthorized", retryable: false };
  }
  if (cause instanceof Anthropic.RateLimitError) {
    return { failure: "rate_limited", retryable: true };
  }
  if (cause instanceof Anthropic.NotFoundError) {
    return { failure: "not_found", retryable: false };
  }
  if (
    cause instanceof Anthropic.BadRequestError ||
    cause instanceof Anthropic.UnprocessableEntityError
  ) {
    // Anthropic returns billing problems as a 400 with `invalid_request_error`,
    // indistinguishable by class from a genuinely malformed request — so the
    // message is the only signal available. Matched on the stable part of the
    // string ("credit balance"), not the whole sentence, which is marketing
    // copy and will be reworded.
    //
    // Worth the string match because the two failures need opposite responses:
    // a schema mismatch is a bug in our request, a billing failure is a valid
    // request the account cannot pay for. Logging the second as the first sent
    // this session debugging a request shape that was never wrong.
    const message = cause instanceof Error ? cause.message : "";
    if (/credit balance|billing|insufficient.*quota/i.test(message)) {
      return { failure: "billing", retryable: false };
    }
    return { failure: "schema_mismatch", retryable: false };
  }
  if (
    cause instanceof Anthropic.InternalServerError ||
    cause instanceof Anthropic.APIConnectionError
  ) {
    return { failure: "unavailable", retryable: true };
  }
  return { failure: "unknown", retryable: false };
}

export function toVendorError(
  cause: unknown,
  context: ErrorContext,
): VendorError {
  const { failure, retryable } = classify(cause);
  const message = cause instanceof Error ? cause.message : String(cause);
  return new VendorError({
    vendor: "anthropic",
    failure,
    message,
    retryable,
    context,
    cause,
  });
}
