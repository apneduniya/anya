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
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import type { Column } from "drizzle-orm";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import { memories } from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import {
  grantedIntoGroup,
  grantedToAsker,
  revokeGrantsForResource,
} from "../scope/index.js";
import type { TurnScope } from "../scope/index.js";
import type {
  MemoryCandidate,
  MemoryMatchStrength,
  MemoryRow,
} from "./types.js";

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

/**
 * Reciprocal Rank Fusion over the three signals, replacing a `GREATEST` that
 * compared **incomparable scales**.
 *
 * Measured 2026-08-12, which is how the bug was found: `ts_rank` returns
 * 0.0991 for a *perfect* full-text match on these rows, while cosine
 * similarity reaches 0.642 for a good match and still returns 0.30 for an
 * unrelated one. Taking the maximum across those therefore let an irrelevant
 * row's mediocre vector score (0.303) outrank an exact keyword hit (0.099).
 * The correct answer was only surviving because trigram happened to return
 * 1.000 alongside it — remove that coincidence and exact matches lose.
 *
 * That is a ranking defect rather than a visibility one: `matchesQuery` still
 * decides *what is eligible*. But `RECALL_LIMIT` caps what gets injected, so on
 * a corpus of any size wrong ordering means the right memory is silently absent
 * — which is precisely how retrieval turns into confident wrong answers.
 *
 * RRF fixes it by discarding magnitudes entirely and fusing **positions**:
 * each signal ranks the candidates independently, and a row scores
 * `1/(k + rank)` from each. A row ranked first by full-text and last by
 * vectors still beats one ranked mid-table by both. `k = 60` is the constant
 * from the original RRF paper and the de-facto default in hybrid search.
 *
 * The `> 0` guards are load-bearing: without them, every row that a signal
 * did not match at all still receives credit for its position among the
 * zeroes, which is how RRF quietly turns into "average of noise".
 */
const RRF_K = 60;

function rrfTerm(
  rankExpr: ReturnType<typeof sql>,
  hitExpr: ReturnType<typeof sql>,
) {
  return sql`CASE WHEN ${hitExpr} THEN 1.0 / (${RRF_K} + ${rankExpr}) ELSE 0 END`;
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

/**
 * `db.execute` bypasses drizzle's value mapping as well as its column-name
 * mapping, so a `timestamptz` arrives as a string and a `real` may arrive as
 * one too — the builder-based paths hand back `Date` and `number`.
 *
 * Both bugs were found the same way, minutes apart, by printing a real memory
 * block rather than by any test: first `observedAt` was `undefined` (names),
 * then `observedAt.toISOString` was not a function (values). Normalising here
 * rather than at the call sites means the two query paths cannot disagree about
 * what a `MemoryRow` contains, which is the actual invariant worth protecting.
 */
function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function asNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : asDate(value);
}

function toMemoryRow(
  row: typeof memories.$inferSelect,
  matchStrength: MemoryMatchStrength | null = null,
): MemoryRow {
  return {
    id: row.id,
    subjectJid: row.subjectJid as Jid,
    scope: row.scope,
    scopeGroupJid: row.scopeGroupJid as Jid | null,
    kind: row.kind,
    content: row.content,
    sourceMessageId: row.sourceMessageId,
    authoredByJid: row.authoredByJid as Jid,
    observedAt: asDate(row.observedAt),
    validFrom: asDate(row.validFrom),
    validTo: asNullableDate(row.validTo),
    supersededBy: row.supersededBy,
    confidence: Number(row.confidence),
    forgottenReason: row.forgottenReason,
    matchStrength,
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
      const closed = await tx
        .update(memories)
        .set({ validTo: candidate.observedAt, supersededBy: inserted.id })
        .where(and(eq(memories.id, supersede.id), isNull(memories.validTo)))
        .returning({ id: memories.id });

      // A superseded row loses its shares too, for the same reason a forgotten
      // one does (plan 0001, S32) — and this is the path that actually happens
      // in practice. Found by walking a real forget through
      // `pnpm mock:whatsapp`: the row was already superseded by an extracted
      // correction, so `forgetMemory` reported "not yours", its revoke never
      // ran, and a live `group` grant was left pointing at a row nobody should
      // still be reading. Recall filters on `validTo` so nothing surfaced, but
      // "a filter somewhere else saves us" is not the property to rely on when
      // the table itself says the share is live.
      //
      // Guarded on the update actually closing a row: the `isNull(validTo)`
      // predicate means a second, racing supersede of the same id changes
      // nothing, and it must then not revoke either.
      if (closed.length > 0) {
        await revokeGrantsForResource(
          tx,
          () => candidate.observedAt,
          "memory",
          supersede.id,
        );
      }
    }

    return toMemoryRow(inserted);
  });
}

export interface RecallAsker {
  readonly askerJid: Jid;
  /** Resolved from `organiser_scope` (org-wide) — see memory.md, "Who counts as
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
  /** Role tiers the asker currently holds (`identity/loadHeldRoleTierIds`), for
   * matching `role`-subject grants. Empty just means no role grant applies. */
  readonly roleTierIds: ReadonlySet<string>;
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
 * The entitlement/room/rapport clauses `recallRelevantMemories` and
 * `getRecordForSubject` both need, factored out once so the two read paths
 * cannot silently drift apart from each other the way the pre-`scope/`
 * hand-written copies did (see `scope/visible.ts`'s own header). Mirrors
 * `scope/visible.ts`'s `isEntitled`/`roomAllows` exactly — that module is the
 * pure, unit-tested statement of the rule; this is its SQL form.
 */
function buildVisibilityClauses(
  asker: RecallAsker,
  turn: TurnScope,
): {
  readonly entitlement: ReturnType<typeof or>;
  readonly room: ReturnType<typeof or> | undefined;
  readonly live: ReturnType<typeof and>;
} {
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
    // Grants WIDEN access, so this has to be part of the WHERE rather than a
    // filter applied afterwards: a row the base scope excludes is never in the
    // result set to be re-admitted (plan 0001 Phase 3).
    grantedToAsker("memory", memories.id, {
      jid: asker.askerJid,
      groupJids: asker.groupJids,
      roleTierIds: asker.roleTierIds,
    }),
  );

  // In a group, the only rows that may be spoken are that same group's — or a
  // row explicitly shared *into* this group by a grant. Deliberately
  // independent of `entitlement` above: a member of two groups is entitled to
  // both, and may still only hear one of them here.
  const room =
    turn.kind === "dm"
      ? undefined
      : or(
          and(
            eq(memories.scope, "group"),
            eq(memories.scopeGroupJid, turn.groupJid),
          ),
          grantedIntoGroup("memory", memories.id, turn.groupJid),
        );

  // `rapport` rows are the most sensitive class, so without
  // `ask_rapport_memory` you see only your own — *unless* one was explicitly
  // granted to you.
  const rapportGate = asker.hasRapportCapability
    ? undefined
    : or(
        ne(memories.kind, "rapport"),
        eq(memories.subjectJid, asker.askerJid),
        grantedToAsker("memory", memories.id, {
          jid: asker.askerJid,
          groupJids: asker.groupJids,
          roleTierIds: asker.roleTierIds,
        }),
      );

  const live = and(
    isNull(memories.validTo),
    isNull(memories.forgottenReason),
    // Explicit — see the identical comment this used to carry inline in
    // `recallRelevantMemories`: `internal` is not excluded "by construction",
    // since `grantedToAsker` matches on grant subject alone and never looks
    // at `scope`.
    ne(memories.scope, "internal"),
    rapportGate,
  );

  return { entitlement, room, live };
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
 *    `organisers` needs `organiser_scope`, `internal` is nobody's.
 * 2. **Room** — may it be said here? In a group, only that group's own rows.
 *    A DM is the narrowest room, so anything entitled may be said there.
 *
 * `internal` is excluded by an explicit `!=` in the `live` clause. It used to be
 * described as excluded "by construction" — that was wrong once grants arrived,
 * since the grant branch matches on subject and never looks at `scope`.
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
  const { entitlement, room, live } = buildVisibilityClauses(asker, turn);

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
      : await rankedByFusion(db, visibleWhere, trimmed, vector);

  return {
    rows: rows.map((row) =>
      "fts_hit" in row
        ? toMemoryRow(row, strengthOf(row as ScoredRow))
        : toMemoryRow(row),
    ),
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
 * A fourth read path, deliberately — see this file's own header on why the
 * other three were considered enough until now. Answers "what do you know
 * about *this named person*" rather than "what's relevant to this query" —
 * ordered by recency, never by text relevance, because the asker isn't
 * searching for a topic, they're asking about a person.
 *
 * Closes a real, confirmed gap (2026-08-20): `recallRelevantMemories` matches
 * the asker's own message text against memory *content*, but a memory's
 * content rarely repeats its own subject's name ("Organizes hackathons...",
 * never "Krish organizes hackathons..."), so asking about someone by name
 * found nothing even when that person had real, populated memories — the
 * classifier-facing tools (`whatdoyouknow`) are self-only by design and
 * `search_chat_history` searches raw message text, not identity, so neither
 * one could answer this either. Same visibility rules as
 * `recallRelevantMemories`, reused via `buildVisibilityClauses` rather than
 * re-derived, so this can never grant a third-party question access
 * `recallRelevantMemories` itself would refuse.
 */
export async function getRecordForSubject(
  db: Db,
  asker: RecallAsker,
  turn: TurnScope,
  subjectJid: Jid,
  limit = RECALL_LIMIT,
): Promise<RecallResult> {
  const { entitlement, room, live } = buildVisibilityClauses(asker, turn);
  const visibleWhere = and(
    live,
    entitlement,
    room,
    eq(memories.subjectJid, subjectJid),
  );

  const rows = await db
    .select()
    .from(memories)
    .where(visibleWhere)
    .orderBy(desc(memories.observedAt))
    .limit(limit);

  return {
    rows: rows.map((row) => toMemoryRow(row)),
    roomBlockedCount: await countRoomBlocked(
      db,
      turn,
      and(live, eq(memories.subjectJid, subjectJid)),
      entitlement,
      undefined,
    ),
  };
}

/**
 * The RRF-ordered read. Expressed as one raw statement rather than through the
 * query builder because window functions have to see the *filtered* candidate
 * set — ranking before visibility is applied would rank rows this asker may not
 * see, and their positions would then shift everyone else's scores.
 *
 * Two CTEs, deliberately: `eligible` applies visibility and computes the three
 * raw signals; `positioned` turns each into a rank. Fusion happens only in the
 * final ORDER BY, so no magnitude is ever compared against another.
 *
 * `observedAt` remains the tiebreak, so an exact tie still prefers the more
 * recent fact — the behaviour before fusion existed.
 *
 * **Every column is aliased explicitly**, and that is not stylistic. `execute`
 * returns raw driver rows, not drizzle-mapped ones, so the snake_case column
 * names come through untouched — `observed_at`, not `observedAt`. The first
 * version of this function selected `*` and every recall crashed on
 * `observedAt.toISOString()` (caught 2026-08-12 by printing a real block, not
 * by any test, because no unit test exercises this path against a real
 * driver). Aliasing here keeps the raw shape identical to
 * `memories.$inferSelect`, so `toMemoryRow` needs no second mapping and cannot
 * drift from the builder-based path.
 */
/** A fusion row carries the raw signals alongside the columns, so the caller can
 * label how it was found without re-running anything. */
type ScoredRow = typeof memories.$inferSelect & {
  readonly fts_hit: boolean;
  readonly trgm_hit: boolean;
  readonly cos_hit: boolean;
};

/**
 * Keyword signals mean the query's own words are present; the vector alone
 * means only the *topic* is.
 *
 * Must use **the same thresholds `matchesQuery` used**, not `> 0`. The first
 * version tested `trgm > 0` and labelled almost every row `exact`, because
 * `word_similarity` returns a small non-zero for nearly any pair of English
 * strings — measured: "food restrictions" against "Priya is vegetarian and
 * avoids dairy" is well above zero while being a purely semantic match. A label
 * that says `exact` for everything is worse than no label at all: it is a
 * confident signal pointing the wrong way, on the exact question ("can I assert
 * this?") the label exists to answer.
 *
 * `fts > 0` needs no threshold because `to_tsvector @@ plainto_tsquery` is
 * already boolean — a non-zero rank means the query's stems genuinely occur.
 */
function strengthOf(row: ScoredRow): MemoryMatchStrength {
  return row.fts_hit || row.trgm_hit ? "exact" : "similar";
}

async function rankedByFusion(
  db: Db,
  visibleWhere: ReturnType<typeof and>,
  query: string,
  vector: string | null,
): Promise<ScoredRow[]> {
  const hasQuery = query.length > 0;
  const ftsScore = hasQuery
    ? sql`ts_rank(to_tsvector('english', ${memories.content}), plainto_tsquery('english', ${query}))`
    : sql`0`;
  const ftsHit = hasQuery
    ? sql`(to_tsvector('english', ${memories.content}) @@ plainto_tsquery('english', ${query}))`
    : sql`false`;
  const trgmScore = hasQuery
    ? sql`word_similarity(${query}, ${memories.content})`
    : sql`0`;
  const trgmHit = hasQuery
    ? sql`(word_similarity(${query}, ${memories.content}) >= ${WORD_SIMILARITY_THRESHOLD})`
    : sql`false`;
  const cosScore =
    vector === null
      ? sql`0`
      : sql`COALESCE(1 - (${memories.embedding} <=> ${vector}::vector), 0)`;
  const cosHit =
    vector === null
      ? sql`false`
      : sql`(${memories.embedding} IS NOT NULL AND (${memories.embedding} <=> ${vector}::vector) <= ${MAX_COSINE_DISTANCE})`;

  const rows = await db.execute(sql`
    WITH eligible AS (
      SELECT ${memories}.*,
             ${ftsScore}  AS fts,
             ${trgmScore} AS trgm,
             ${cosScore}  AS cos,
             ${ftsHit}    AS fts_hit,
             ${trgmHit}   AS trgm_hit,
             ${cosHit}    AS cos_hit
      FROM ${memories}
      WHERE ${visibleWhere}
    ),
    positioned AS (
      SELECT eligible.*,
             rank() OVER (ORDER BY fts  DESC) AS r_fts,
             rank() OVER (ORDER BY trgm DESC) AS r_trgm,
             rank() OVER (ORDER BY cos  DESC) AS r_cos
      FROM eligible
    )
    SELECT
      id,
      subject_jid       AS "subjectJid",
      scope,
      scope_group_jid   AS "scopeGroupJid",
      kind,
      content,
      source_message_id AS "sourceMessageId",
      authored_by_jid   AS "authoredByJid",
      observed_at       AS "observedAt",
      valid_from        AS "validFrom",
      valid_to          AS "validTo",
      superseded_by     AS "supersededBy",
      confidence,
      forgotten_reason  AS "forgottenReason",
      created_at        AS "createdAt",
      fts_hit, trgm_hit, cos_hit
    FROM positioned
    ORDER BY (
      ${rrfTerm(sql`r_fts`, sql`fts_hit`)}
      + ${rrfTerm(sql`r_trgm`, sql`trgm_hit`)}
      + ${rrfTerm(sql`r_cos`, sql`cos_hit`)}
    ) DESC, observed_at DESC
    LIMIT ${RECALL_LIMIT}
  `);
  return rows as unknown as ScoredRow[];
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
  //
  // A row shared *into* this room by a grant is not blocked at all, so it is
  // subtracted here too — otherwise recall would show the row and, in the same
  // breath, claim one match could not be shown.
  const blockedByRoom = and(
    ne(memories.scope, "group"),
    not(grantedIntoGroup("memory", memories.id, turn.groupJid)),
  );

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
export interface OwnRecord {
  /** What may be *said* where this was asked. In a DM that is everything
   * entitled; in a group it is that group's rows plus anything shared into it. */
  readonly rows: readonly MemoryRow[];
  /**
   * How many of the caller's own rows exist but cannot be read out here.
   * Always `0` in a DM, which is the narrowest room and hides nothing.
   *
   * **Counts only non-group-scoped rows** — `private` and `organisers` — and
   * never a sibling group's, which is the same rule `countRoomBlocked` follows
   * and for the same reason: telling the Design group "and 3 more" when those
   * three live in Web3 discloses that this person has activity in a room Design
   * cannot see. Their own private rows are already implied by the question they
   * just asked out loud.
   */
  readonly hiddenHereCount: number;
}

export async function getOwnRecord(
  db: Db,
  subjectJid: Jid,
  /**
   * Where the question was asked. Optional, defaulting to the caller's own DM,
   * so existing callers keep the unfiltered behaviour they already relied on.
   *
   * This parameter is why the tool can be offered in a group at all. It used to
   * be absent, `getOwnRecord` was absolute by design (memory.md: "if a person
   * cannot inspect their own record, the record should not exist"), and exposing
   * it in a group printed a member's `private` rows to forty people. The answer
   * is not to withhold the tool — self-inspection is the person's right — but to
   * apply the *room* half of visibility to the answer, exactly as recall does.
   * Entitlement needs no check here: every row is the caller's own.
   */
  turn: TurnScope = { kind: "dm", peerJid: subjectJid },
): Promise<OwnRecord> {
  const mine = and(
    eq(memories.subjectJid, subjectJid),
    isNull(memories.validTo),
    isNull(memories.forgottenReason),
    ne(memories.scope, "internal"),
  );

  const rows = await db
    .select()
    .from(memories)
    .where(
      turn.kind === "dm"
        ? mine
        : and(
            mine,
            or(
              and(
                eq(memories.scope, "group"),
                eq(memories.scopeGroupJid, turn.groupJid),
              ),
              grantedIntoGroup("memory", memories.id, turn.groupJid),
            ),
          ),
    )
    .orderBy(desc(memories.observedAt));

  return {
    rows: rows.map((row) => toMemoryRow(row)),
    hiddenHereCount:
      turn.kind === "dm"
        ? 0
        : await countOwnHiddenHere(db, subjectJid, turn.groupJid),
  };
}

async function countOwnHiddenHere(
  db: Db,
  subjectJid: Jid,
  groupJid: Jid,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(memories)
    .where(
      and(
        eq(memories.subjectJid, subjectJid),
        isNull(memories.validTo),
        isNull(memories.forgottenReason),
        ne(memories.scope, "internal"),
        // Non-group-scoped only — see `OwnRecord.hiddenHereCount`.
        ne(memories.scope, "group"),
        not(grantedIntoGroup("memory", memories.id, groupJid)),
      ),
    );
  return row?.count ?? 0;
}

export type ForgetResult = "forgotten" | "not_found_or_not_yours";

export interface ForgetOutcome {
  readonly result: ForgetResult;
  /** How many active shares were revoked along with the tombstone. Returned
   * rather than swallowed so Anya can say "and I've un-shared it from the two
   * places you'd shared it" instead of a bare "done" — the person who shared it
   * is the one who most needs to know the sharing stopped. */
  readonly grantsRevoked: number;
}

/**
 * `/forget` — tombstones (`validTo = now`, `forgottenReason` recorded),
 * never a hard delete. The `subjectJid` filter is not defense in depth, it
 * is the entire safety property: this is the only write path in the module
 * that takes an id from outside (a person naming which memory to forget),
 * and requiring it to match the caller's own JID is what makes that safe to
 * expose as a tool at all.
 *
 * **Revokes the row's shares in the same transaction** (plan 0001, S32). Before
 * this, forgetting a shared row left its `scope_grants` rows active, and the two
 * halves of visibility then disagreed: the base scope stopped admitting the row
 * while a live grant kept pointing at it. Recall filters on `forgottenReason`
 * so nothing actually surfaced — but the grant sitting there active is a
 * correctness trap for every *future* reader of that table (a `loadGrantsFor`
 * caller, an audit view, the S32 "who can still see this" question), and "the
 * thing that saves us is a filter somewhere else" is not a property to rely on.
 * Forgetting must mean un-shared, not merely un-shown.
 *
 * One transaction, deliberately, so a crash between the two statements cannot
 * leave a tombstoned row with live shares — precisely the state this fixes.
 */
/**
 * Plan 0006 D8's self-authored-and-currently-believed scope: the rows a
 * deleted source message may auto-forget. Deliberately narrower than "every
 * row this message produced" — `subjectJid = subjectJid` excludes any
 * third-party-authored row the same message may also have produced (plan
 * 0006 D4), since deleting one's own words is not the same act as denying a
 * claim someone else made about a third party. `validTo IS NULL AND
 * forgottenReason IS NULL` excludes anything already superseded or
 * forgotten — forgetting the original message must not resurrect or double-
 * tombstone a row that has already moved on.
 */
export async function findSelfAuthoredMemoriesBySourceMessage(
  db: Db,
  sourceMessageId: string,
  subjectJid: Jid,
): Promise<readonly { readonly id: string }[]> {
  return await db
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(
        eq(memories.sourceMessageId, sourceMessageId),
        eq(memories.subjectJid, subjectJid),
        isNull(memories.validTo),
        isNull(memories.forgottenReason),
      ),
    );
}

export async function forgetMemory(
  db: Db,
  callerJid: Jid,
  memoryId: string,
  reason: string,
  now: Date,
): Promise<ForgetOutcome> {
  return await db.transaction(async (tx) => {
    const updated = await tx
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

    // Only when the tombstone actually landed. Revoking on a failed forget
    // would let anyone un-share anyone else's row by naming its id — the exact
    // hole the `subjectJid` filter above exists to close.
    if (updated.length === 0) {
      return { result: "not_found_or_not_yours", grantsRevoked: 0 };
    }

    const grantsRevoked = await revokeGrantsForResource(
      tx,
      () => now,
      "memory",
      memoryId,
    );
    return { result: "forgotten", grantsRevoked };
  });
}

export type RestoreResult =
  | "restored"
  | "nothing_to_restore"
  | "not_found_or_not_yours";

/**
 * Undoes the most recent supersession of the caller's own record — plan 0001,
 * P1: announcing a replacement makes a wrong one *noticeable*, this is what
 * makes it *reversible*.
 *
 * Without it, the only recovery from a bad extraction was to restate the fact
 * and hope the extractor got it right the second time, which is not a recovery
 * so much as another roll of the same dice. Supersession has always been a
 * tombstone rather than a delete, so the data to restore was there the whole
 * time; nothing could reach it.
 *
 * Restores the row that was superseded **most recently**, and tombstones the row
 * that replaced it — the inverse of what `insertMemory` did, so "undo that"
 * leaves the record in the state it was in beforehand rather than leaving both
 * live and the contradiction unresolved.
 *
 * `subjectJid` gates it exactly as `forgetMemory` does: this is the only other
 * write path reachable from chat, and it may only ever touch the caller's own
 * rows.
 */
export async function restoreSupersededMemory(
  db: Db,
  callerJid: Jid,
  clock: Clock,
  /**
   * How far back an undo may reach.
   *
   * This is the guard that replaced a confirmation prompt. Undo is deliberately
   * ungated (`tools/memory/tool-classification.ts`), which removes the round
   * trip that would otherwise have caught a model reaching for it on a vague
   * "that's wrong" — so the reach is bounded structurally instead. Restoring a
   * preference someone superseded months ago is not an undo, it is a surprise,
   * and the person would have no reason to connect it to what they just said.
   */
  maxAgeMs = 24 * 60 * 60_000,
): Promise<{ result: RestoreResult; restoredContent: string | null }> {
  const cutoff = new Date(clock().getTime() - maxAgeMs);
  return await db.transaction(async (tx) => {
    // The most recently superseded row of this person's. `validTo` is when the
    // replacement happened, so ordering by it finds the latest replacement
    // rather than the oldest fact.
    const [victim] = await tx
      .select({
        id: memories.id,
        content: memories.content,
        supersededBy: memories.supersededBy,
      })
      .from(memories)
      .where(
        and(
          eq(memories.subjectJid, callerJid),
          isNotNull(memories.validTo),
          isNotNull(memories.supersededBy),
          // A row that was *forgotten* is not a supersession and must not be
          // resurrected by an undo — the person asked for that one to go.
          isNull(memories.forgottenReason),
          gt(memories.validTo, cutoff),
        ),
      )
      .orderBy(desc(memories.validTo))
      .limit(1);

    if (!victim) return { result: "nothing_to_restore", restoredContent: null };

    // If the row that replaced this one was itself *forgotten*, the person has
    // already had their say twice: they corrected the fact, then deleted the
    // correction. Restoring the pre-correction row would hand back the very
    // thing they corrected, which is the opposite of an undo. A `forget` is a
    // deliberate act; a supersession is an automatic one, and only the automatic
    // one is safe to reverse.
    if (victim.supersededBy !== null) {
      const [replacement] = await tx
        .select({ forgottenReason: memories.forgottenReason })
        .from(memories)
        .where(eq(memories.id, victim.supersededBy));
      if (replacement && replacement.forgottenReason !== null) {
        return { result: "nothing_to_restore", restoredContent: null };
      }
    }

    await tx
      .update(memories)
      .set({ validTo: null, supersededBy: null })
      .where(eq(memories.id, victim.id));

    // Tombstone the replacement rather than deleting it: the audit trail should
    // still show that something was recorded and then undone.
    if (victim.supersededBy !== null) {
      await tx
        .update(memories)
        .set({
          validTo: clock(),
          forgottenReason: "undone — it replaced a record the subject restored",
        })
        .where(
          and(
            eq(memories.id, victim.supersededBy),
            eq(memories.subjectJid, callerJid),
          ),
        );
    }

    return { result: "restored", restoredContent: victim.content };
  });
}

/** The allowed-supersede-id set `extract.ts` builds from the batch it already
 * loaded via `getOwnRecord` — kept here rather than duplicated in every
 * caller. */
export function idsOf(rows: readonly MemoryRow[]): ReadonlySet<string> {
  return new Set(rows.map((r) => r.id));
}
