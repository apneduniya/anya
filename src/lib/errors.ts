/**
 * One error taxonomy for the whole system.
 *
 * Vendor adapters map every external failure onto `VendorError` so that retry and
 * degradation policy lives in one place instead of being reimplemented per vendor.
 * Callers never see an HTTP status code or a vendor error string
 * (agents/conventions/vendor-adapters.md rule 3).
 */

/** Why an external call failed, normalised across every vendor. */
export type VendorFailure =
  | "rate_limited"
  | "unauthorized"
  | "not_found"
  | "unavailable"
  | "schema_mismatch"
  /**
   * The credential is valid but the account cannot pay — no credits, spend cap
   * reached, plan expired.
   *
   * Distinct from `unauthorized` and from `schema_mismatch`, both of which it
   * was previously conflated with, because the *operator action* differs and
   * that is the only reason this taxonomy exists. `unauthorized` says "fix the
   * key", `schema_mismatch` says "fix the request", and this says "the key and
   * request are fine, go add credits". Observed 2026-08-12: an Anthropic
   * billing failure arrived as HTTP 400 and was logged as `schema_mismatch`,
   * which would send someone debugging the request shape for a problem that
   * lives in a billing console.
   */
  | "billing"
  | "unknown";

export interface ErrorContext {
  readonly [key: string]: string | number | boolean | null | undefined;
}

/** Base class so structured context travels with the error, never interpolated into a message. */
export class AnyaError extends Error {
  readonly context: ErrorContext;

  constructor(
    message: string,
    context: ErrorContext = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.context = context;
  }
}

/** A failure from an external service, already normalised by its adapter. */
export class VendorError extends AnyaError {
  readonly vendor: string;
  readonly failure: VendorFailure;
  /** Whether a retry could plausibly succeed. Retry policy reads this, not the failure kind. */
  readonly retryable: boolean;

  constructor(args: {
    vendor: string;
    failure: VendorFailure;
    message: string;
    retryable?: boolean;
    context?: ErrorContext;
    cause?: unknown;
  }) {
    super(
      args.message,
      { vendor: args.vendor, failure: args.failure, ...args.context },
      {
        cause: args.cause,
      },
    );
    this.vendor = args.vendor;
    this.failure = args.failure;
    this.retryable = args.retryable ?? defaultRetryable(args.failure);
  }
}

function defaultRetryable(failure: VendorFailure): boolean {
  switch (failure) {
    case "rate_limited":
    case "unavailable":
      return true;
    case "unauthorized":
    case "not_found":
    case "schema_mismatch":
    // Not retryable on purpose, and not on a backoff either: retrying a
    // billing failure burns a request per attempt and cannot succeed until a
    // human tops up an account. The exhaustive switch is what forced this
    // decision to be made rather than defaulted.
    case "billing":
    case "unknown":
      return false;
  }
}

/** Configuration or wiring is wrong. Never retryable; fail fast at boot. */
export class ConfigError extends AnyaError {}

/**
 * A guardrail refused an action: the FSM disallowed the rule in this state, the
 * proactive budget was spent, a dedupe key already existed, or a Notion override
 * suppressed it. Expected in normal operation — log at info, never at error.
 */
export class SuppressedError extends AnyaError {
  readonly reason: string;

  constructor(reason: string, context: ErrorContext = {}) {
    super(`suppressed: ${reason}`, context);
    this.reason = reason;
  }
}

/** The asker's role does not permit the requested intent (permissions-and-intents.md). */
export class NotPermittedError extends AnyaError {
  readonly intent: string;
  readonly role: string;

  constructor(intent: string, role: string) {
    super(`role '${role}' may not '${intent}'`, { intent, role });
    this.intent = intent;
    this.role = role;
  }
}
