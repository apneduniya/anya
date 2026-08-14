/**
 * The `usage_records` read/write surface (plan 0005 Phase 3, usage tracking
 * half — decided 2026-08-14: real dollar cost, one org-wide pool,
 * warn-then-block). Nothing here computes a cost — see `pricing.ts` for the
 * per-token rates this table's callers use before writing a row.
 */
import { and, gte, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { usageRecords } from "../db/schema.js";

export type UsageKind =
  | "main_turn"
  | "classifier"
  | "embedding"
  | "transcription";

export interface RecordUsageInput {
  readonly organizationId: string;
  readonly kind: UsageKind;
  readonly model: string;
  readonly costUsd: number;
}

export async function recordUsage(
  db: Db,
  input: RecordUsageInput,
): Promise<void> {
  // A cost of exactly 0 is a real, valid reading (a cache-only call, a
  // free/local operation) — only a genuinely negative or non-finite value
  // is a caller bug worth refusing rather than silently recording garbage
  // into a ledger this codebase's own cap enforcement trusts.
  if (!Number.isFinite(input.costUsd) || input.costUsd < 0) {
    throw new Error(
      `recordUsage: refusing to record a non-finite or negative cost (${input.costUsd})`,
    );
  }
  await db.insert(usageRecords).values({
    organizationId: input.organizationId,
    kind: input.kind,
    model: input.model,
    costUsd: input.costUsd,
  });
}

/**
 * Total real spend for an organization from the start of the current
 * calendar month (`chapterTimezone`'s own "human-facing date arithmetic
 * happens in the chapter's zone, never UTC" rule — reconciliation.md case
 * 14 — applies here too: a month boundary should land where the chapter's
 * own day actually rolls over, not at UTC midnight).
 */
export async function getMonthToDateCostUsd(
  db: Db,
  organizationId: string,
  now: Date,
  chapterTimezone: string,
): Promise<number> {
  const monthStartInZone = startOfMonthInTimezone(now, chapterTimezone);
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${usageRecords.costUsd}), 0)` })
    .from(usageRecords)
    .where(
      and(
        sql`${usageRecords.organizationId} = ${organizationId}`,
        gte(usageRecords.recordedAt, monthStartInZone),
      ),
    );
  return Number(rows[0]?.total ?? 0);
}

/** The first instant of the current calendar month, *as that month is
 * understood in the chapter's own timezone* — computed via `Intl` rather
 * than a UTC-only `Date` manipulation, since a UTC month boundary can be
 * hours off from the chapter's actual local midnight.
 *
 * Approach: read year/month for `now` in the target zone, treat
 * "<year>-<month>-01T00:00:00" as if it were UTC to get a reference instant,
 * then find that same zone's actual UTC offset *at that reference instant*
 * (by comparing a UTC render of it against a zoned render) and subtract it.
 * One correction pass, not iterative — a DST transition falling exactly on
 * the 1st at midnight is a real edge case, but off by at most the DST
 * delta (typically one hour) for that one day of the year, which does not
 * affect this function's actual use (a coarse monthly cap boundary, not a
 * billing-grade cutover).
 */
export function startOfMonthInTimezone(now: Date, timezone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "numeric",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);

  const naiveUtcMidnight = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
  const offsetMinutes = timezoneOffsetMinutesAt(naiveUtcMidnight, timezone);
  return new Date(naiveUtcMidnight.getTime() - offsetMinutes * 60_000);
}

/** Minutes to ADD to a local wall-clock time in `timezone` to get UTC, at
 * approximately the given instant (offset changes are at most a DST delta
 * away from any nearby instant, immaterial for this module's own coarse
 * monthly-boundary use). Uses `formatToParts` rather than a `toLocaleString`
 * + `new Date(string)` round-trip — that round-trip depends on the JS
 * engine's own date-string parser accepting whatever locale format
 * `toLocaleString` happens to produce, which is implementation-defined and
 * was confirmed unreliable here directly (a real unit test caught it
 * returning a silent, wrong zero offset). */
function timezoneOffsetMinutesAt(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  // The zoned wall-clock reading at `at`, reinterpreted as if it were UTC —
  // the difference between this and the real `at` is exactly the zone's
  // offset from UTC at that instant.
  const asIfUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asIfUtc - at.getTime()) / 60_000);
}
