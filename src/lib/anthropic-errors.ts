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
