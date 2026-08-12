/**
 * Domain types for the memory ledger (agents/architecture/memory.md).
 *
 * Deliberately not a re-export of drizzle's inferred `memories` row type —
 * callers outside this module see a stable shape owned by `memory/`, not
 * whatever the schema module happens to infer this migration (same posture
 * `transport/types.ts` takes on zaileys).
 */
import type { Jid } from "../transport/types.js";

export type MemoryScope = "private" | "organisers" | "group" | "internal";

/**
 * Closed on purpose — see `src/db/schema.ts`'s `memoryKindEnum` comment.
 * `"rapport"` is the one deliberate exception to "no inferred attributes";
 * every other kind is fact-only.
 */
export type MemoryKind =
  | "preference"
  | "skill"
  | "commitment"
  | "fact"
  | "correction"
  | "rapport";

export interface MemoryRow {
  readonly id: string;
  readonly subjectJid: Jid;
  readonly scope: MemoryScope;
  /** WHICH group, when `scope === "group"`; `null` for every other scope —
   * the database enforces that pairing in both directions (plan 0001 finding
   * D1). Before this existed, `scope: "group"` meant "some group", so a fact
   * stated in one group was recalled in all of them. */
  readonly scopeGroupJid: Jid | null;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly sourceMessageId: string;
  readonly authoredByJid: Jid;
  readonly observedAt: Date;
  readonly validFrom: Date;
  readonly validTo: Date | null;
  readonly supersededBy: string | null;
  readonly confidence: number;
  readonly forgottenReason: string | null;
}

/** What `extract.ts` hands `repository.ts` to insert — provenance fields are
 * required, never optional, matching the table's own NOT NULL columns. */
export interface MemoryCandidate {
  readonly subjectJid: Jid;
  readonly scope: MemoryScope;
  /** Required, not optional, and not defaulted anywhere: a `group` candidate
   * without a JID is rejected by the database's CHECK constraint rather than
   * silently stored as visible-everywhere. */
  readonly scopeGroupJid: Jid | null;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly sourceMessageId: string;
  readonly authoredByJid: Jid;
  readonly observedAt: Date;
  /** Defaults to 1 (repository-side) when omitted. */
  readonly confidence?: number;
  /**
   * The content embedded (ADR 0014), or omitted when embeddings are
   * unavailable. Optional rather than required precisely because a memory must
   * still be writable with no `OPENAI_API_KEY` and no reachable provider — the
   * row is the record of truth, the vector is a derived cache of it.
   */
  readonly embedding?: readonly number[] | null;
}
