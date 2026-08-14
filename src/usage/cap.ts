/**
 * The one place "should this turn be allowed to start" is decided (plan
 * 0005 Phase 3) — warn-then-block, one org-wide pool, real dollar cost.
 *
 * Deliberately a check-before-start, not a check-and-reserve: this
 * codebase's own cost figures (`ResultEvent.usage.costUsd`, a classifier's
 * real token usage) are only known *after* a call completes, so there is
 * nothing to atomically reserve in advance. A turn already in flight when
 * the cap is crossed is allowed to finish — plan 0005's own CB3 names this
 * as the accepted tradeoff ("finish the current turn, block the next,
 * never leave a half-done side effect"), not a race this module tries to
 * close with a lock.
 */
import type { Db } from "../db/index.js";
import { getMonthToDateCostUsd } from "./repository.js";

export interface UsageCapCheck {
  readonly blocked: boolean;
  /** `true` once spend has crossed the warn threshold, whether or not it
   * has also crossed the cap itself (a turn that pushes spend from 79% to
   * 105% in one call should still warn, not skip straight past it). */
  readonly warn: boolean;
  readonly spentUsd: number;
  readonly capUsd: number | null;
}

/**
 * `capUsd: null` (the cap is unconfigured) always returns
 * `{ blocked: false, warn: false }` — absent-means-disabled, matching every
 * other optional feature in this codebase's config.
 */
export async function checkUsageCap(
  db: Db,
  organizationId: string,
  now: Date,
  chapterTimezone: string,
  capUsd: number | undefined,
  warnThresholdFraction: number,
): Promise<UsageCapCheck> {
  if (capUsd === undefined) {
    return { blocked: false, warn: false, spentUsd: 0, capUsd: null };
  }
  const spentUsd = await getMonthToDateCostUsd(
    db,
    organizationId,
    now,
    chapterTimezone,
  );
  return {
    blocked: spentUsd >= capUsd,
    warn: spentUsd >= capUsd * warnThresholdFraction,
    spentUsd,
    capUsd,
  };
}

/** The deterministic warning line appended to a reply — never model-
 * authored (core rule 1: the decision to speak, and what gets said about
 * system state, is code, not the model's own words). Kept short: this
 * rides along at the end of an otherwise normal reply, not a takeover of
 * it. */
export function usageWarningLine(check: UsageCapCheck): string | null {
  if (!check.warn || check.capUsd === null) return null;
  const spent = check.spentUsd.toFixed(2);
  const cap = check.capUsd.toFixed(2);
  return check.blocked
    ? `[This month's usage cap ($${cap}) has been reached — spent $${spent} so far. Further requests will be paused until next month or the cap is raised.]`
    : `[Heads up: this month's usage is at $${spent} of the $${cap} cap.]`;
}
