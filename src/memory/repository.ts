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
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Column } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { memories } from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import type { TurnScope } from "../scope/index.js";
import type { MemoryCandidate, MemoryRow } from "./types.js";

/** `memory.md`'s own number — "cap the injected set (say 15 rows)". */
export const RECALL_LIMIT = 15;

/**
 * How close a query has to be to a run of words in the content before trigram
 * matching accepts it. Postgres's own default for the `<%` operator is 0.6.
 *
 * 0.5 was chosen by measurement, not taste (2026-08-12, against real rows):
 * the typo "vegitarian" scores **0.571** against "Priya is vegetarian and
 * avoids dairy" — just under the default, so 0.6 rejects exactly the class of
 * miss this exists to catch. Below about 0.45 unrelated phrases start
 * scoring, so the useful window is narrow.
 */
const WORD_SIMILARITY_THRESHOLD = 0.5;

/**
 * Cosine-distance cut for the vector signal — 0 is identical, 2 is opposite.
 *
 * **Measured 2026-08-12** against real `text-embedding-3-small` vectors at 512
 * dimensions and the actual rows in this database. The previous value, 0.55,
 * was a guess and was **wrong in the worst direction**: every genuine match
 * scored 0.589 or higher, so 0.55 would have rejected all of them and made
 * embeddings a no-op that looked configured.
 *
 * What the queries actually score against the row they should find:
 *
 *   "dietary preferences"          → 0.589   ✓ should match
 *   "food restrictions"            → 0.606   ✓
 *   "what can't she eat"           → 0.610   ✓
 *   "who is sorting the location"  → 0.630   ✓
 *   "should I call or message"     → 0.674   ✓
 *   "ticket pricing for the hackathon" → 0.655   ✗ should not
 *   "what is the wifi password"    → 0.832   ✗
 *
 * **The distributions overlap, so no threshold is clean.** Admitting the
 * weakest true match (0.674) also admits a false one at 0.655. 0.65 is chosen
 * to take four of the five genuine matches while excluding both observed
 * false positives, rather than chasing the fifth and letting noise in.
 *
 * That overlap is survivable because this is a *floor*, not a ranking: the
 * vector term is OR'd with full-text and trigram, `rankQuery` sorts by the
 * strongest signal, and `RECALL_LIMIT` caps the set — so a weak semantic match
 * sorts below an exact keyword hit rather than displacing it. The threshold's
 * only job is stopping a query from matching half the table.
 *
 * Re-measure when the corpus grows. Seven queries against three rows is a
 * small sample, and the honest caveat is that "ticket pricing for the
 * hackathon" scoring 0.655 against a venue-booking row is arguably not even
 * wrong — both are event logistics. That label was a judgement call, not a
 * fact.
 */
const MAX_COSINE_DISTANCE = 0.65;

/**
 * Relevance is full-text **or** trigram: `to_tsvector` handles stemming and
 * word order, trigram handles misspellings and partial words that stemming
 * cannot reach.
 *
 * **What this does not do, stated plainly so nobody assumes otherwise:** it is
 * not semantic search. Measured against a real row, "dietary preferences"
 * scores 0.125 against "Priya is vegetarian and avoids dairy" and
 * "food restrictions" scores 0.000 — both correctly rejected, both things a
 * person would obviously expect to match. Trigram fixes *typos*, not
 * *synonyms*. Closing that gap needs embeddings and a `vector` column, which
 * needs an embedding provider, which is an ADR-level decision (plan 0002 §2).
 *
 * `word_similarity(query, content)` is used with an explicit threshold rather
 * than the `<%` operator, which reads its threshold from a session GUC. An
 * explicit comparison cannot be changed out from under the query by a
 * connection-pool setting, at the cost of not using the GIN index as directly
 * — an acceptable trade at chapter scale, where these tables are thousands of
 * rows, not millions.
 */
function matchesQuery(column: Column, query: string, vector: string | null) {
  const keyword =
    query.length === 0
      ? sql`false`
      : sql`(
          to_tsvector('english', ${column}) @@ plainto_tsquery('english', ${query})
          OR word_similarity(${query}, ${column}) >= ${WORD_SIMILARITY_THRESHOLD}
        )`;
  if (vector === null) return sql`(${keyword})`;
  // `embedding IS NOT NULL` is load-bearing: pgvector's `<=>` yields NULL for a
  // NULL vector, and `NULL < x` is NULL, not false — without the guard an
  // un-embedded row would neither match nor be excluded predictably.
  return sql`(
    ${keyword}
    OR (
      ${memories.embedding} IS NOT NULL
      AND (${memories.embedding} <=> ${vector}::vector) <= ${MAX_COSINE_DISTANCE}
    )
  )`;
}

/** Ranks by whichever signal is stronger, so a full-text hit is never pushed
 * below a merely-similar one. */
function rankQuery(column: Column, query: string, vector: string | null) {
  const keyword =
    query.length === 0
      ? sql`0`
      : sql`GREATEST(
          ts_rank(to_tsvector('english', ${column}), plainto_tsquery('english', ${query})),
          word_similarity(${query}, ${column})
        )`;
  if (vector === null) return sql<number>`${keyword}`;
  // COALESCE, not a bare expression: an un-embedded row must score 0 on this
  // signal rather than NULL, or GREATEST would return NULL and sink a row that
  // full-text matched perfectly.
  return sql<number>`GREATEST(
    ${keyword},
    COALESCE(1 - (${memories.embedding} <=> ${vector}::vector), 0)
  )`;
}

/**
 * pgvector's text input form. Returned as a string rather than bound as an
 * array because the driver has no vector type of its own.
 *
 * `null` for a null or empty vector, which is what makes every "embeddings
 * unavailable" path collapse to one branch instead of several.
 */
function toVectorLiteral(embedding: readonly number[] | null): string | null {
  if (embedding === null || embedding.length === 0) return null;
  return `[${embedding.join(",")}]`;
}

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
        embedding: candidate.embedding ? [...candidate.embedding] : null,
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
   * the organiser role, concretely".
   *
   * Gates the `organisers` scope and **nothing else**. It used to also open
   * every `private` row of every person; that bypass was broader than
   * `memory.md`'s own scope table ("private: the subject, and Anya") and was
   * removed by decision on 2026-08-12 (plan 0001 §6 Q1). */
  readonly isOrganiser: boolean;
  readonly hasRapportCapability: boolean;
  /** Every group the asker is *currently* in (`identity/sync.ts`'s
   * `loadGroupMemberships`). Empty is normal and means no group-scoped row is
   * visible — never a reason to fall back to something more permissive. */
  readonly groupJids: ReadonlySet<Jid>;
}

export interface RecallResult {
  readonly rows: readonly MemoryRow[];
  /**
   * How many rows the asker **is** entitled to but which cannot be spoken in
   * this room — always 0 in a DM, since a DM is the narrowest room there is.
   *
   * A count, never content: plan 0001 §4.1. Injecting the rows themselves
   * with an instruction not to repeat them would make a prompt instruction
   * the security boundary, which rule 9 rejects outright. The model must
   * never hold what it must not say, so it gets a number and an invitation
   * to offer to continue in DM.
   */
  readonly roomBlockedCount: number;
}

/**
 * The recall path memory.md actually specifies: relevance (native Postgres
 * full-text, no vector store — "chapter-scale data does not need a vector
 * store on day one") then recency, capped at `RECALL_LIMIT`, excluding any
 * tombstoned or superseded row.
 *
 * Visibility is **two independent questions**, mirroring `scope/visible.ts`
 * exactly (that module is the pure, unit-tested statement of the rule; this
 * is its SQL form, and the two must not drift):
 *
 * 1. **Entitlement** — is this asker allowed to know it? `private` is the
 *    subject's alone, `group:<jid>` needs current membership of *that* group,
 *    `organisers` needs `event_admin`, `internal` is nobody's.
 * 2. **Room** — may it be said here? In a group, only that group's own rows.
 *    A DM is the narrowest room, so anything entitled may be said there.
 *
 * `internal` is excluded by construction rather than by an explicit `!=`:
 * it simply appears in no branch of the entitlement clause, so no future edit
 * to a filter can accidentally admit it.
 *
 * `queryText` empty/whitespace-only degrades to a plain recency-ordered read
 * (still filtered both ways) rather than a `to_tsquery` call on empty input,
 * which would throw.
 */
export async function recallRelevantMemories(
  db: Db,
  asker: RecallAsker,
  turn: TurnScope,
  queryText: string,
  /**
   * The query embedded (ADR 0014). `null` whenever no vector is available —
   * no `OPENAI_API_KEY`, provider unreachable, or embeddings simply not in
   * use — and every one of those degrades to the full-text-plus-trigram
   * behaviour that shipped before this existed. Relevance gets worse; nothing
   * fails, and no row the keyword signals would have found is hidden.
   */
  queryEmbedding: readonly number[] | null = null,
): Promise<RecallResult> {
  // Branched in TypeScript rather than templating booleans into the SQL —
  // every input here is known at call time, so there is no reason to make
  // Postgres re-evaluate them per row, and it keeps each clause a plain,
  // auditable drizzle condition instead of a hand-built literal.
  const groupJids = [...asker.groupJids];
  const entitlement = or(
    and(eq(memories.scope, "private"), eq(memories.subjectJid, asker.askerJid)),
    // An asker in no groups contributes no clause at all. `inArray` with an
    // empty list is not portable across drivers, and "member of nothing"
    // must deny rather than degrade into an always-true comparison.
    groupJids.length > 0
      ? and(
          eq(memories.scope, "group"),
          inArray(memories.scopeGroupJid, groupJids),
        )
      : undefined,
    asker.isOrganiser
      ? eq(memories.scope, "organisers")
      : and(
          eq(memories.scope, "organisers"),
          eq(memories.subjectJid, asker.askerJid),
        ),
  );

  // In a group, the only rows that may be spoken are that same group's. Note
  // this is deliberately independent of `entitlement` above: a member of two
  // groups is entitled to both, and may still only hear one of them here.
  const room =
    turn.kind === "dm"
      ? undefined
      : and(
          eq(memories.scope, "group"),
          eq(memories.scopeGroupJid, turn.groupJid),
        );

  const rapportGate = asker.hasRapportCapability
    ? undefined
    : or(ne(memories.kind, "rapport"), eq(memories.subjectJid, asker.askerJid));

  const live = and(
    isNull(memories.validTo),
    isNull(memories.forgottenReason),
    rapportGate,
  );

  const trimmed = queryText.trim();
  const vector = toVectorLiteral(queryEmbedding);
  const relevance =
    trimmed.length === 0 && vector === null
      ? undefined
      : matchesQuery(memories.content, trimmed, vector);

  const visibleWhere = and(live, entitlement, room, relevance);

  const rows =
    trimmed.length === 0 && vector === null
      ? await db
          .select()
          .from(memories)
          .where(visibleWhere)
          .orderBy(desc(memories.observedAt))
          .limit(RECALL_LIMIT)
      : await db
          .select()
          .from(memories)
          .where(visibleWhere)
          .orderBy(
            desc(rankQuery(memories.content, trimmed, vector)),
            desc(memories.observedAt),
          )
          .limit(RECALL_LIMIT);

  return {
    rows: rows.map(toMemoryRow),
    roomBlockedCount: await countRoomBlocked(
      db,
      turn,
      live,
      entitlement,
      relevance,
    ),
  };
}

/**
 * Rows the asker is entitled to but which this room forbids — the number
 * behind `context.ts`'s "N remembered items match but are scoped to your DM"
 * marker. Skipped entirely for a DM, where nothing is ever room-blocked, so
 * the common path costs no extra query.
 */
async function countRoomBlocked(
  db: Db,
  turn: TurnScope,
  live: ReturnType<typeof and>,
  entitlement: ReturnType<typeof or>,
  relevance: ReturnType<typeof sql> | undefined,
): Promise<number> {
  if (turn.kind === "dm") return 0;

  // Only rows blocked because this room is **broader** than they are — a
  // private or organisers row whose owner is standing in a group. Rows from
  // a *sibling* group are deliberately excluded from the count.
  //
  // Caught by live testing, and it is a leak rather than a nicety: telling
  // the Web3 group "3 remembered items match but can't be shown here" when
  // those items live in the Design group reveals that Design has relevant
  // activity, to people with no access to it. The marker exists so someone
  // can be offered their *own* private context in a DM (plan 0001 §4.1);
  // nothing about another room is ever offerable, so nothing about another
  // room should be counted.
  const blockedByRoom = ne(memories.scope, "group");

  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(memories)
    .where(and(live, entitlement, blockedByRoom, relevance));
  return row?.count ?? 0;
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

/** The allowed-supersede-id set `extract.ts` builds from the batch it already
 * loaded via `getOwnRecord` — kept here rather than duplicated in every
 * caller. */
export function idsOf(rows: readonly MemoryRow[]): ReadonlySet<string> {
  return new Set(rows.map((r) => r.id));
}
