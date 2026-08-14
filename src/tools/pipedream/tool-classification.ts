/**
 * Read/write classification for Pipedream-served tools — the same job
 * `tools/notion/tool-classification.ts` did for one vendor's fixed package,
 * generalised to a broker whose tool set is genuinely dynamic per app and can
 * change between refreshes.
 *
 * That difference in kind is why this is not a hardcoded map the way Notion's
 * was. Notion shipped one `@notionhq/notion-mcp-server` version with a fixed
 * `tools/list`, reviewed once and pinned. Pipedream serves whichever tools an
 * app's integration currently exposes, discovered by connecting and calling
 * `tools/list` (never guessed — ADR 0011 §4) and cached in
 * `db/schema.ts`'s `pipedream_tool_cache`, refreshed on demand.
 *
 * Resolution order, and the reasoning for each step:
 *
 * 1. **`PIPEDREAM_TOOL_OVERRIDES`** — a hand-reviewed table, exactly like
 *    Notion's, for tools someone has actually looked at and decided. Always
 *    wins, because a human review is strictly more trustworthy than a vendor's
 *    self-reported hint.
 * 2. **The cached annotation**, if the tool has one. `readOnlyHint` is a
 *    signal, never proof — the MCP spec itself says clients "MUST consider
 *    tool annotations to be untrusted unless they come from trusted servers"
 *    (modelcontextprotocol.io/specification/2025-06-18/server/tools), and
 *    measuring our own Notion server found `readOnlyHint` **absent on 12 of 24
 *    tools, including two genuine reads** (`platform-research.md` §28.3). So a
 *    `destructiveHint: true` always forces "write" regardless of
 *    `readOnlyHint`, and an absent or false `readOnlyHint` falls through to
 *    step 3 rather than being read as "therefore a write" — absence is not
 *    itself evidence of anything.
 * 3. **`"write"`**, unconditionally. The same fail-safe ADR 0011 §4 chose for
 *    Notion: an unreviewed, unannotated tool can only ever cost an unnecessary
 *    confirmation prompt, never a silently-allowed mutation.
 */

export type PipedreamToolClassification = "read" | "write";

export interface PipedreamToolAnnotations {
  readonly readOnlyHint: boolean | null;
  readonly destructiveHint: boolean | null;
  readonly idempotentHint: boolean | null;
}

/**
 * Hand-reviewed exceptions, keyed by `${appSlug}:${toolName}`. Starts empty —
 * there is no live Pipedream account to connect to and review against yet, so
 * populating this table with names read only from documentation would be
 * exactly the mistake ADR 0011 §4 exists to prevent. Add a row only after
 * `scripts/inspect-mcp-tools.ts` has connected to the real endpoint and listed
 * the real tool.
 */
const PIPEDREAM_TOOL_OVERRIDES: Readonly<
  Record<string, PipedreamToolClassification>
> = {};

function overrideKey(appSlug: string, toolName: string): string {
  return `${appSlug}:${toolName}`;
}

/** Steps 2+3 alone, with no override lookup — factored out so
 * `scripts/check-pipedream-annotations.ts` (plan 0003 §7) can ask "what
 * would the annotation alone say" when validating an override *against*
 * live reality, without that check's own answer being masked by the very
 * override it's trying to verify. */
export function classifyFromAnnotationOnly(
  cached: PipedreamToolAnnotations | null,
): PipedreamToolClassification {
  if (cached !== null) {
    if (cached.destructiveHint === true) return "write";
    if (cached.readOnlyHint === true) return "read";
  }
  return "write";
}

export function classifyPipedreamTool(
  appSlug: string,
  toolName: string,
  cached: PipedreamToolAnnotations | null,
): PipedreamToolClassification {
  const override = PIPEDREAM_TOOL_OVERRIDES[overrideKey(appSlug, toolName)];
  if (override !== undefined) return override;
  return classifyFromAnnotationOnly(cached);
}

export interface OverrideEntry {
  readonly appSlug: string;
  readonly toolName: string;
  readonly classification: PipedreamToolClassification;
}

/**
 * Every hand-reviewed override, parsed back into its parts. What
 * `scripts/check-pipedream-annotations.ts` diffs against a live `tools/list`
 * call — a human review disagreeing with what Pipedream now actually
 * reports is exactly the drift ADR 0011 §4's "verify, don't guess" posture
 * exists to catch, and it can only be caught by re-checking, since an
 * override always wins over the annotation regardless.
 */
export function listOverrideEntries(): readonly OverrideEntry[] {
  return Object.entries(PIPEDREAM_TOOL_OVERRIDES).map(
    ([key, classification]) => {
      const separator = key.indexOf(":");
      return {
        appSlug: key.slice(0, separator),
        toolName: key.slice(separator + 1),
        classification,
      };
    },
  );
}
