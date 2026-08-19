/**
 * The scope vocabulary — one set of names used identically by memory,
 * archive, attachments, MCP accounts and (from Phase 5) the filesystem,
 * bash and browser primitives. Plan 0001 §3.
 *
 * The point of putting this in its own module rather than letting each
 * subsystem keep its own notion of visibility: `memory/repository.ts` and
 * `archive/repository.ts` currently hand-write the *same* predicate in three
 * places (plan 0001, finding D7), and they have already drifted from each
 * other — memory scopes an organiser to `scope = private` rows while archive
 * gives an organiser an entirely unfiltered read. One vocabulary and one
 * predicate is the fix; this file is the vocabulary half.
 *
 * Deliberately **not** a re-export of the `memory_scope` pgEnum: that enum's
 * `group` value is scope-*less* (plan 0001, finding D1 — it says "a group",
 * not "which group"), which is exactly the bug Phase 2 fixes. Modelling the
 * intended shape here first, with no schema dependency, is what lets Phase 1
 * land without touching a single call site.
 */
import type { Jid } from "../transport/types.js";

/**
 * Where a turn is running — derived from the chat a message arrived in, not
 * from anything the sender says. `deriveTurnScope` is the only constructor.
 *
 * There is no `organisers` or `internal` turn scope on purpose: those are
 * *resource* scopes (a way of labelling a row's audience), never a room a
 * conversation happens in. A message always arrives in either a DM or a
 * group, and nothing else.
 */
export type TurnScope =
  | {
      readonly kind: "dm";
      /** The human on the other side. For a WhatsApp DM this is also the
       * `messages.chatId`, since a 1:1 chat has no separate room id — see
       * `archive/repository.ts`'s header note, verified against how
       * `recordInboundMessage`/`recordOutboundMessage` populate it. */
      readonly peerJid: Jid;
    }
  | {
      readonly kind: "group";
      readonly groupJid: Jid;
      /** `false` when the message came from a group that exists on WhatsApp
       * but has no `chapter_groups` row (ADR 0013's "discovery mode"). Such
       * a turn still has a real, distinct group scope — two unconfigured
       * groups must not share state — but nothing scoped to it should ever
       * be treated as belonging to the organization. */
      readonly configured: boolean;
    };

/**
 * A resource's audience. The serialized form (`serializeScope`) is what goes
 * in a database column; this discriminated union is what code reasons about.
 */
export type ResourceScope =
  /** Exactly one person: `ownerJid`. No organiser override, no Creator
   * override — decided 2026-08-12 (plan 0001 §6 Q1). See `visible.ts`'s
   * `visibleTo` for the enforcement and the reasoning. */
  | { readonly kind: "private"; readonly ownerJid: Jid }
  /** Everyone currently in this specific group. "Currently" matters: plan
   * 0001 finding D9 — membership is checked at read time, not baked in when
   * the row was written, so leaving a group removes access to its scope. */
  | { readonly kind: "group"; readonly groupJid: Jid }
  /** Derived from the `organiser_scope` capability, org-wide — never an
   * enumerated list of people, so it self-maintains as tiers change
   * (`agents/architecture/memory.md`, "Who counts as the organiser role"). */
  | { readonly kind: "organisers" }
  /** Anya's own operational notes. No human audience at all: excluded from
   * recall *and* from self-inspection. */
  | { readonly kind: "internal" };

/** Who a grant is made out to. A `role` grant is preferred over `person`
 * wherever a role exists: it grants and revokes automatically as tiers
 * change, which an enumerated list of JIDs cannot do (plan 0001, S14/S15). */
export type GrantSubject =
  | { readonly kind: "person"; readonly jid: Jid }
  | { readonly kind: "role"; readonly roleTierId: string }
  | { readonly kind: "group"; readonly groupJid: Jid };

/**
 * One share, layered on top of a resource's base scope. Never a scope in its
 * own right — see plan 0001 §3.1 on why "specific people" must not be a base
 * scope (it would make the number of live sandboxes combinatorial in
 * sharing habits).
 *
 * Shaped after `role_grants` deliberately, down to `source`: a share made by
 * a human must never be revocable by an automated sync, which is the exact
 * protection `directory/reconcile.ts` already relies on for role grants.
 */
export interface Grant {
  readonly subject: GrantSubject;
  readonly grantedByJid: Jid;
  readonly grantedAt: Date;
  /** Non-null once revoked. Revocation stops *future* reads; it cannot
   * un-deliver a copy already sent to someone (plan 0001, S13). */
  readonly revokedAt: Date | null;
  readonly source: "manual";
}

/**
 * What `visibleTo` needs to know about the person asking. Assembled by the
 * caller from the same resolved capability set the turn already has — this
 * module never reads the database, so it stays pure and directly testable.
 */
export interface Asker {
  readonly jid: Jid;
  /** Holds `organiser_scope`, org-wide. Gates the `organisers` scope and
   * nothing else — notably **not** `private` (plan 0001 §6 Q1). */
  readonly isOrganiser: boolean;
  /** Every group the asker is currently a participant of. Empty is normal (a
   * DM-only contact) and must not be treated as an error.
   *
   * Backed by `group_participants` since Phase 2, read fresh per turn via
   * `identity/sync.ts`'s `loadGroupMemberships` — never cached on the contact,
   * because a cached membership set is how "left last week, still reading"
   * happens (plan 0001, S6).
   *
   * An empty set denies every group-scoped read, which is the correct failure
   * direction while a group's participant sync has not yet run. Callers must
   * not substitute a membership source that merely looks plausible — "has
   * spoken in this group before" counts lurkers out and leavers in. */
  readonly groupJids: ReadonlySet<Jid>;
  /** Role tiers the asker currently holds, for `role`-subject grants. */
  readonly roleTierIds: ReadonlySet<string>;
}

/** The database representation. `private` and `group` carry their own
 * discriminator so a column value is self-describing — a bare `"group"` (the
 * shape today) is precisely what finding D1 is about. */
export type SerializedScope =
  | `private:${string}`
  | `group:${string}`
  | "organisers"
  | "internal";

export function serializeScope(scope: ResourceScope): SerializedScope {
  switch (scope.kind) {
    case "private":
      return `private:${scope.ownerJid}`;
    case "group":
      return `group:${scope.groupJid}`;
    case "organisers":
      return "organisers";
    case "internal":
      return "internal";
  }
}

/**
 * The three `memories` columns as one `ResourceScope`.
 *
 * Added when the first non-SQL consumer appeared (`share.ts`): until then every
 * caller hand-wrote `and(eq(scope, ...), eq(scopeGroupJid, ...))` inside a query
 * and never needed the value form. Anything that reasons about a row's audience
 * in TypeScript should use this rather than re-deriving it, so the column-to-
 * scope mapping exists once.
 *
 * Throws on a contradictory row rather than guessing, matching `grants.ts`'s
 * `toSubject`: the `memories_group_scope_has_jid` CHECK makes a group row
 * without a JID unreachable, so reaching it means the constraint was dropped —
 * precisely when "assume it means nobody" or "assume it means everybody" would
 * be at its most dangerous.
 */
export function resourceScopeOf(row: {
  readonly scope: string;
  readonly scopeGroupJid: string | null;
  readonly subjectJid: string;
}): ResourceScope {
  switch (row.scope) {
    case "private":
      return { kind: "private", ownerJid: row.subjectJid as Jid };
    case "organisers":
      return { kind: "organisers" };
    case "internal":
      return { kind: "internal" };
    case "group":
      if (row.scopeGroupJid !== null) {
        return { kind: "group", groupJid: row.scopeGroupJid as Jid };
      }
      break;
  }
  throw new Error(
    `memories row has scope="${row.scope}" with scope_group_jid=${String(row.scopeGroupJid)} — the memories_group_scope_has_jid CHECK should make this impossible`,
  );
}

/**
 * Returns `null` rather than throwing on anything unrecognised. A scope
 * column is data that outlives the code that wrote it — an old row, a
 * hand-edited value, or a value from a future migration must degrade to
 * "nobody can see this" rather than crashing a message handler. Same posture
 * `identity/capabilities.ts` already takes when it silently drops stale
 * capability keys: config drift should reduce access, never break delivery.
 */
export function parseScope(raw: string): ResourceScope | null {
  if (raw === "organisers") return { kind: "organisers" };
  if (raw === "internal") return { kind: "internal" };

  const separator = raw.indexOf(":");
  if (separator <= 0) return null;
  const kind = raw.slice(0, separator);
  const value = raw.slice(separator + 1);
  if (value.length === 0) return null;

  if (kind === "private") return { kind: "private", ownerJid: value as Jid };
  if (kind === "group") return { kind: "group", groupJid: value as Jid };
  return null;
}
