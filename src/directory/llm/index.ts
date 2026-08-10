/**
 * Public surface of `directory/llm/` — the only export other modules should
 * use. `client.ts`/`errors.ts`/`schema.ts` are internal to this directory,
 * matching the same shape as `transport/zaileys/` and
 * `directory/google-sheets/`.
 */
import type { Logger } from "../../lib/logger.js";
import {
  matchRowsToOrganization,
  type DomainOption,
  type LlmMatchConfig,
  type MatchInputRow,
  type RoleTierOption,
} from "./client.js";
import type { RowMatch } from "./schema.js";

export type {
  DomainOption,
  LlmMatchConfig,
  MatchInputRow,
  RoleTierOption,
} from "./client.js";
export type { RowMatch } from "./schema.js";

/**
 * Keeps each call comfortably within a normal context window and, more
 * importantly, keeps a single failure's blast radius to one chunk rather
 * than the whole sheet (ADR 0009's "a single failure means nothing partially
 * normalised needs reconciling against" — true per chunk, not just overall).
 * GDG-chapter scale (leads + core, not the full member roster) sits well
 * under this in one call; this only matters for an organization large enough
 * to need it.
 */
const MAX_ROWS_PER_CALL = 200;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function matchAllRows(
  config: LlmMatchConfig,
  deps: { log: Logger },
  rows: readonly MatchInputRow[],
  domains: readonly DomainOption[],
  roleTiers: readonly RoleTierOption[],
): Promise<readonly RowMatch[]> {
  const batches = chunk(rows, MAX_ROWS_PER_CALL);
  const results: RowMatch[] = [];
  for (const batch of batches) {
    const matches = await matchRowsToOrganization(
      config,
      deps,
      batch,
      domains,
      roleTiers,
    );
    results.push(...matches);
  }
  return results;
}
