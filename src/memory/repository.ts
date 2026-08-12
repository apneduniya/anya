/**
 * The memory ledger's read/write surface (agents/architecture/memory.md).
 *
 * Three entry points, deliberately not one general-purpose query:
 *
 * - `insertMemory` — the only way a row is ever created. Optionally
 *   supersedes a prior row in the same transaction (never a separate step —
 *   a crash between them would leave two "currently valid" rows for the same
 *   fact, which is exactly the duplication this table exists to prevent).
 * - `recallRelevantMemories` — the asker-role-filtered, relevance-ranked path
 *   `context.ts` calls every turn. This is the one that must never leak a
 *   scope the asker isn't entitled to; get it wrong and Anya becomes a
 *   gossip channel (memory.md's own words).
 * - `getOwnRecord` / `forgetMemory` — the consent-command path
 *   (`/whatdoyouknow`, `/forget`). Both are subject-scoped by construction:
 *   `getOwnRecord` only ever takes the caller's own JID as the subject to
 *   look up, `forgetMemory` requires the caller's JID to match the row's
 *   `subjectJid` before it will touch it — neither can be pointed at
 *   someone else's row by a different id.
 *
 * `db` is a parameter, not an import (agents/conventions/typescript.md),
 * matching every other repository in this codebase.
 */
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { memories } from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import type { MemoryCandidate, MemoryKind, MemoryRow } from "./types.js";

/** `memory.md`'s own number — "cap the injected set (say 15 rows)". */
export const RECALL_LIMIT = 15;

function toMemoryRow(row: typeof memories.$inferSelect): MemoryRow {
  return {
    id: row.id,
    subjectJid: row.subjectJid as Jid,
    scope: row.scope,
    scopeGroupJid: row.scopeGroupJid as Jid | null,
    kind: row.kind,
    content: row.content,
    sourceMessageId: row.sourceMessageId,
    authoredByJid: row.authoredByJid as Jid,
    observedAt: row.observedAt,
    validFrom: row.validFrom,
    validTo: row.validTo,
    supersededBy: row.supersededBy,
    confidence: row.confidence,
    forgottenReason: row.forgottenReason,
  };
}

/**
 * The currently-valid rows for one subject+kind — what `extract.ts` shows
 * the classifier so it can decide whether a new statement contradicts one of
 * them, and what `insertMemory`'s `supersedes` argument is validated
 * against (never trust an id the classifier names that isn't actually in
 * this set — see that function's doc comment).
 */
export async function loadCurrentBySubjectAndKind(
  db: Db,
  subjectJid: Jid,
  kind: MemoryKind,
): Promise<readonly MemoryRow[]> {
  const rows = await db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.subjectJid, subjectJid),
        eq(memories.kind, kind),
        isNull(memories.validTo),
        isNull(memories.forgottenReason),
      ),
    )
    .orderBy(desc(memories.observedAt))
    .limit(10);
  return rows.map(toMemoryRow);
}

/**
 * Inserts one new row, and — only when `supersedes` is given AND actually
 * present in `allowedSupersedeIds` — marks that prior row's `validTo`/
 * `supersededBy` in the same transaction. The `allowedSupersedeIds` check
 * exists because `supersedes` originates from an LLM classifier
 * (`extract.ts`): trusting an id it names without checking it was actually
 * one of the rows it was shown would let a hallucinated id silently no-op
 * (superseding nothing) or, worse, race a concurrent write — validating
 * against a set *this call* already fetched closes that gap.
 */
export async function insertMemory(
  db: Db,
  candidate: MemoryCandidate,
  supersede?: {
    readonly id: string;
    readonly allowedSupersedeIds: ReadonlySet<string>;
  },
): Promise<MemoryRow> {
  if (supersede && !supersede.allowedSupersedeIds.has(supersede.id)) {
    throw new Error(
      `insertMemory: refusing to supersede id ${supersede.id} — not in the allowed set this call was given`,
    );
  }

  return await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(memories)
      .values({
        subjectJid: candidate.subjectJid,
        scope: candidate.scope,
        scopeGroupJid: candidate.scopeGroupJid,
        kind: candidate.kind,
        content: candidate.content,
        sourceMessageId: candidate.sourceMessageId,
        authoredByJid: candidate.authoredByJid,
        observedAt: candidate.observedAt,
        confidence: candidate.confidence ?? 1,
      })
      .returning();

    if (!inserted) {
      throw new Error("insertMemory: insert returned no row");
    }

    if (supersede) {
      await tx
        .update(memories)
        .set({ validTo: candidate.observedAt, supersededBy: inserted.id })
        .where(and(eq(memories.id, supersede.id), isNull(memories.validTo)));
    }

    return toMemoryRow(inserted);
  });
}

export interface RecallAsker {
  readonly askerJid: Jid;
  /** Resolved from `event_admin` (org-wide) — see memory.md, "Who counts as
   * the organiser role, concretely". */
  readonly isOrganiser: boolean;
  readonly hasRapportCapability: boolean;
}

/**
 * The recall path memory.md actually specifies: relevance (native Postgres
 * full-text, no vector store — "chapter-scale data does not need a vector
 * store on day one") then recency, scope-filtered by the *asker*, never the
 * subject, capped at `RECALL_LIMIT`. Excludes `scope: "internal"`
 * unconditionally (Anya-only notes, never surfaced to anyone) and any
 * tombstoned or superseded row.
 *
 * `queryText` empty/whitespace-only degrades to a plain recency-ordered read
 * (still scope-filtered) rather than a `to_tsquery` call on empty input,
 * which would throw.
 */
export async function recallRelevantMemories(
  db: Db,
  asker: RecallAsker,
  queryText: string,
): Promise<readonly MemoryRow[]> {
  // Branched in TypeScript rather than templating the JS booleans into the
  // SQL itself — `asker.isOrganiser`/`hasRapportCapability` are already
  // known at call time, so there is no reason to make Postgres re-evaluate
  // them per row, and it keeps every clause here a plain, easily-audited
  // drizzle condition instead of a hand-built boolean literal.
  const organisersScope = asker.isOrganiser
    ? eq(memories.scope, "organisers")
    : and(
        eq(memories.scope, "organisers"),
        eq(memories.subjectJid, asker.askerJid),
      );
  const privateScope = asker.isOrganiser
    ? eq(memories.scope, "private")
    : and(
        eq(memories.scope, "private"),
        eq(memories.subjectJid, asker.askerJid),
      );
  const visibility = or(
    eq(memories.scope, "group"),
    organisersScope,
    privateScope,
  );

  const rapportGate = asker.hasRapportCapability
    ? undefined
    : or(ne(memories.kind, "rapport"), eq(memories.subjectJid, asker.askerJid));

  const baseWhere = and(
    isNull(memories.validTo),
    isNull(memories.forgottenReason),
    visibility,
    rapportGate,
  );

  const trimmed = queryText.trim();
  if (trimmed.length === 0) {
    const rows = await db
      .select()
      .from(memories)
      .where(baseWhere)
      .orderBy(desc(memories.observedAt))
      .limit(RECALL_LIMIT);
    return rows.map(toMemoryRow);
  }

  const rank = sql<number>`ts_rank(to_tsvector('english', ${memories.content}), plainto_tsquery('english', ${trimmed}))`;
  const rows = await db
    .select()
    .from(memories)
    .where(
      and(
        baseWhere,
        sql`to_tsvector('english', ${memories.content}) @@ plainto_tsquery('english', ${trimmed})`,
      ),
    )
    .orderBy(desc(rank), desc(memories.observedAt))
    .limit(RECALL_LIMIT);
  return rows.map(toMemoryRow);
}

/**
 * `/whatdoyouknow` — every currently-valid row where the caller IS the
 * subject, with no capability or scope check at all, including `rapport`
 * rows about them. Excludes `scope: "internal"` — those are Anya's own
 * operational notes, not a personal record about the subject in the sense
 * memory.md's consent section means (a design call, not a re-litigation of
 * "if a person cannot inspect their own record, the record should not
 * exist" — an internal note is not *about* them the way a fact/preference/
 * rapport row is).
 */
export async function getOwnRecord(
  db: Db,
  subjectJid: Jid,
): Promise<readonly MemoryRow[]> {
  const rows = await db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.subjectJid, subjectJid),
        isNull(memories.validTo),
        isNull(memories.forgottenReason),
        ne(memories.scope, "internal"),
      ),
    )
    .orderBy(desc(memories.observedAt));
  return rows.map(toMemoryRow);
}

export type ForgetResult = "forgotten" | "not_found_or_not_yours";

/**
 * `/forget` — tombstones (`validTo = now`, `forgottenReason` recorded),
 * never a hard delete. The `subjectJid` filter is not defense in depth, it
 * is the entire safety property: this is the only write path in the module
 * that takes an id from outside (a person naming which memory to forget),
 * and requiring it to match the caller's own JID is what makes that safe to
 * expose as a tool at all.
 */
export async function forgetMemory(
  db: Db,
  callerJid: Jid,
  memoryId: string,
  reason: string,
  now: Date,
): Promise<ForgetResult> {
  const updated = await db
    .update(memories)
    .set({ validTo: now, forgottenReason: reason })
    .where(
      and(
        eq(memories.id, memoryId),
        eq(memories.subjectJid, callerJid),
        isNull(memories.validTo),
      ),
    )
    .returning({ id: memories.id });
  return updated.length > 0 ? "forgotten" : "not_found_or_not_yours";
}

/** The allowed-supersede-id set `extract.ts` builds from a batch it already
 * loaded (`loadCurrentBySubjectAndKind` / `getOwnRecord`) — kept here rather
 * than duplicated in every caller. */
export function idsOf(rows: readonly MemoryRow[]): ReadonlySet<string> {
  return new Set(rows.map((r) => r.id));
}
