/**
 * Combines a parsed sheet row with its LLM domain/role match into one
 * decided record — the one place that resolves the genuine ambiguity in a
 * null match: **blank domain text** (an intentionally org-wide role, like a
 * top lead) is not the same thing as **non-blank text the model couldn't
 * match** (a real problem worth flagging). The LLM schema doesn't
 * distinguish these — it just returns null either way — so this function is
 * where that distinction actually gets made, once, rather than re-derived
 * wherever a `MatchedRow` is read.
 */
import type { ParsedRow } from "./row.js";
import type { RowMatch } from "./llm/index.js";

export interface MatchedRow extends ParsedRow {
  readonly domainSlug: string | null;
  readonly roleTierSlug: string | null;
  readonly needsReview: boolean;
  readonly reviewReason: string | null;
}

export function combineRowsWithMatches(
  rows: readonly ParsedRow[],
  matches: readonly RowMatch[],
): readonly MatchedRow[] {
  const matchByRow = new Map(matches.map((m) => [m.rowNumber, m]));

  return rows.map((row): MatchedRow => {
    const match = matchByRow.get(row.rowNumber);
    if (!match) {
      // The LLM call omitted this row entirely — treat as unmatched, not a
      // crash. This should not happen if the model followed instructions,
      // but "the model dropped a row" is exactly the kind of silent failure
      // this pipeline exists to never let through un-flagged.
      return {
        ...row,
        domainSlug: null,
        roleTierSlug: null,
        needsReview: true,
        reviewReason: "no match returned by the model for this row",
      };
    }

    const domainBlank = row.domainText.length === 0;
    const roleBlank = row.roleText.length === 0;
    const domainUnmatched = !domainBlank && match.domainSlug === null;
    const roleUnmatched = !roleBlank && match.roleTierSlug === null;

    const reasons: string[] = [];
    if (domainUnmatched)
      reasons.push(
        `domain text "${row.domainText}" didn't match any configured domain`,
      );
    if (roleUnmatched)
      reasons.push(
        `role text "${row.roleText}" didn't match any configured tier`,
      );
    if (match.confidence === "low" && match.issue) reasons.push(match.issue);

    return {
      ...row,
      domainSlug: domainBlank ? null : match.domainSlug,
      roleTierSlug: roleBlank ? null : match.roleTierSlug,
      needsReview: reasons.length > 0,
      reviewReason: reasons.length > 0 ? reasons.join("; ") : null,
    };
  });
}
