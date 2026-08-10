/**
 * Maps every zaileys/Baileys failure onto the shared `VendorError` taxonomy
 * (agents/conventions/vendor-adapters.md rule 3) — callers elsewhere in the
 * codebase never see a Baileys disconnect-reason string or a raw thrown error.
 *
 * Uses zaileys' OWN exported classification functions (`isFatalDisconnect`,
 * `isRateLimited`) rather than re-deriving the same table by hand — if zaileys
 * changes its classification later, this adapter tracks it for free instead of
 * silently drifting out of sync with a hand-copied table.
 */
import { ZodError } from "zod";
import {
  isFatalDisconnect,
  isRateLimited,
  type DisconnectReasonDomain,
} from "zaileys";
import {
  VendorError,
  type ErrorContext,
  type VendorFailure,
} from "../../lib/errors.js";

/**
 * `bad-session` is the one reason zaileys itself still classifies as
 * non-fatal/retrying (`isFatalDisconnect` returns `false`), but its own docs
 * flag repeated occurrences as corrupted creds where retrying will never help.
 * Everything else maps directly from zaileys' own classification.
 */
export function classifyDisconnectFailure(
  reason: DisconnectReasonDomain,
): VendorFailure {
  if (isRateLimited(reason)) return "rate_limited";
  if (isFatalDisconnect(reason)) return "unauthorized";
  return "unavailable";
}

/**
 * Converts any failure encountered while handling a zaileys event (a zod parse
 * failure, a thrown/rejected error from `client.send()`/`connect()`, or a
 * disconnect) into a `VendorError`. Always `vendor: "zaileys"` so a future
 * adapter swap is visible in every log line without grepping message text.
 */
export function toVendorError(
  cause: unknown,
  context: ErrorContext,
): VendorError {
  if (cause instanceof ZodError) {
    return new VendorError({
      vendor: "zaileys",
      failure: "schema_mismatch",
      message: "zaileys payload did not match the expected shape",
      retryable: false,
      context,
      cause,
    });
  }

  const message = cause instanceof Error ? cause.message : String(cause);
  return new VendorError({
    vendor: "zaileys",
    failure: "unknown",
    message,
    context,
    cause,
  });
}

export interface BadSessionCounter {
  /** Record a `bad-session` disconnect occurrence at the given moment. */
  record(at: Date): void;
  /** True once `threshold` occurrences have landed within `windowMs` of `at`. */
  tripped(at: Date): boolean;
}

/**
 * Sliding-window counter for repeated `bad-session` disconnects. A factory
 * returning a closure, not a class with hidden mutable module state, so a test
 * can construct a fresh one and drive it with fixed `Date`s — no live
 * connection, no wall-clock dependency (agents/conventions/typescript.md:
 * "dependencies are parameters, not imports" — the clock is the caller's job,
 * this counter only ever receives moments explicitly).
 */
export function createBadSessionCounter(opts: {
  threshold: number;
  windowMs: number;
}): BadSessionCounter {
  const occurrences: number[] = [];

  return {
    record(at) {
      occurrences.push(at.getTime());
    },
    tripped(at) {
      const cutoff = at.getTime() - opts.windowMs;
      while (occurrences.length > 0 && (occurrences[0] as number) < cutoff) {
        occurrences.shift();
      }
      return occurrences.length >= opts.threshold;
    },
  };
}
