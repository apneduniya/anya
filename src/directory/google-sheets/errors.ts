/**
 * Maps Google Sheets/auth failures onto the shared `VendorError` taxonomy
 * (agents/conventions/vendor-adapters.md rule 3).
 *
 * `google-spreadsheet` exports no dedicated error class (verified against its
 * bundled types) — it propagates HTTP failures from `ky` and auth failures
 * from `google-auth-library`'s token exchange as plain thrown errors. The
 * shapes below are duck-typed defensively (a `response.status` field where
 * present, message-pattern matching as a fallback) rather than an
 * `instanceof` check against a class this package doesn't export.
 *
 * The specific status codes and message substrings are verified against
 * Google's own API reference and the general Google API error model
 * (AIP-193): 403 PERMISSION_DENIED (sheet not shared with the service
 * account), 404 NOT_FOUND (bad spreadsheet ID), 400 with "Unable to parse
 * range" (bad tab/range name). The exact wording is corroborated by
 * consistent third-party reports, not spelled out verbatim in Google's own
 * troubleshooting page — treat message-substring matches as best-effort, not
 * guaranteed stable across a Google API change.
 */
import {
  VendorError,
  type ErrorContext,
  type VendorFailure,
} from "../../lib/errors.js";

function extractStatus(cause: unknown): number | null {
  if (cause !== null && typeof cause === "object" && "response" in cause) {
    const response = (cause as { response?: unknown }).response;
    if (
      response !== null &&
      typeof response === "object" &&
      "status" in response
    ) {
      const status = (response as { status?: unknown }).status;
      if (typeof status === "number") return status;
    }
  }
  return null;
}

function classify(cause: unknown): {
  failure: VendorFailure;
  retryable: boolean;
} {
  const message = cause instanceof Error ? cause.message : String(cause);
  const status = extractStatus(cause);

  // Auth failures happen before any HTTP status exists — google-auth-library's
  // token exchange rejects with an OAuth error body, commonly `invalid_grant`,
  // for an expired/revoked/malformed service-account key.
  if (message.includes("invalid_grant") || message.includes("Invalid JWT")) {
    return { failure: "unauthorized", retryable: false };
  }
  if (status === 403 || message.includes("PERMISSION_DENIED")) {
    return { failure: "unauthorized", retryable: false };
  }
  if (
    status === 404 ||
    message.includes("NOT_FOUND") ||
    message.includes("not found")
  ) {
    return { failure: "not_found", retryable: false };
  }
  if (status === 400 || message.includes("Unable to parse range")) {
    return { failure: "schema_mismatch", retryable: false };
  }
  if (status === 429) {
    return { failure: "rate_limited", retryable: true };
  }
  if (status !== null && status >= 500) {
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
    vendor: "google-sheets",
    failure,
    message,
    retryable,
    context,
    cause,
  });
}
