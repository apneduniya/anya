/**
 * Time helpers. Every human-facing calculation happens in the chapter's timezone,
 * never UTC — "T-1 day" means one day before the event *in that zone*.
 *
 * The prior WhatsBot codebase hardcoded `Africa/Lome` in every cron job; passing
 * the zone explicitly is how that class of bug stays impossible
 * (agents/architecture/reconciliation.md case 14).
 */
import { DateTime, Duration } from "luxon";

export type Clock = () => Date;

/** The real clock. Injected as a parameter so tests can supply a fixed one. */
export const systemClock: Clock = () => new Date();

export function inZone(at: Date, timezone: string): DateTime {
  return DateTime.fromJSDate(at, { zone: timezone });
}

/** Offset a moment by an ISO duration in the chapter's zone (DST-correct). */
export function shift(at: Date, timezone: string, iso: string): Date {
  return inZone(at, timezone).plus(Duration.fromISO(iso)).toJSDate();
}

/** Start of day in the chapter's zone — the bucket dedupe keys are grouped by. */
export function dayKey(at: Date, timezone: string): string {
  const d = inZone(at, timezone).toISODate();
  if (d === null) throw new Error(`invalid date for timezone '${timezone}'`);
  return d;
}

/**
 * True when a scheduled moment is so far past that acting on it would be worse
 * than silence — a "tomorrow!" reminder three days after the event.
 * The staleness window (reconciliation.md case 8).
 */
export function isStale(
  scheduledFor: Date,
  now: Date,
  windowMs: number,
): boolean {
  return now.getTime() - scheduledFor.getTime() > windowMs;
}

export function isValidTimezone(timezone: string): boolean {
  return DateTime.local().setZone(timezone).isValid;
}
