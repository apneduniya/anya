/**
 * Resolving one Pipedream connection's visibility for one tool — plan 0003
 * §3's resolution order, pure and DB-free so it is testable without Postgres
 * the same way `scope/grants.ts`'s `canShare` is.
 *
 * Reuses `scope/types.ts`'s `ResourceScope` vocabulary rather than inventing a
 * second one: a connection's visibility is the same two-axis question a
 * memory's is (may this person know it exists; may it be used here), so it is
 * enforced through the same `scope/visible.ts` predicate everything else
 * already goes through.
 */
import type { PipedreamToolClassification } from "./tool-classification.js";
import {
  parseScope,
  type Asker,
  type GrantSubject,
  type ResourceScope,
} from "../../scope/types.js";

export interface ConnectionScopeRow {
  /** Non-null for a classification default; null for a tool override — exactly
   * one is set per row, enforced in the database by
   * `pipedream_connection_scopes_exactly_one`. */
  readonly classification: PipedreamToolClassification | "immediate" | null;
  readonly toolName: string | null;
  /** `scope/types.ts`'s `SerializedScope` form. */
  readonly scope: string;
}

/**
 * Resolution order: an exact tool-name override first, else the
 * classification's default, else the narrowest possible scope — the
 * connection owner alone.
 *
 * The owner-only fallback is not a row in the table; it is the hardcoded
 * floor beneath every connection, so a connection with zero scope rows (the
 * moment right after connecting, before anyone has widened anything) is
 * usable by nobody but its connector. Widening is always an explicit act
 * (plan 0003 §3's calendar use case: "even I created it in the grp, its my
 * scope only" — the room a connection is made in is never inferred as its
 * scope).
 */
export function resolveConnectionScope(
  scopes: readonly ConnectionScopeRow[],
  toolName: string,
  classification: PipedreamToolClassification | "immediate",
  connectorJid: string,
): ResourceScope {
  const override = scopes.find(
    (row) => row.toolName === toolName && row.classification === null,
  );
  if (override) {
    const parsed = parseScope(override.scope);
    if (parsed) return parsed;
  }

  const classDefault = scopes.find(
    (row) => row.classification === classification && row.toolName === null,
  );
  if (classDefault) {
    const parsed = parseScope(classDefault.scope);
    if (parsed) return parsed;
  }

  return { kind: "private", ownerJid: connectorJid as Asker["jid"] };
}

/**
 * The attenuation rule for widening a connection's scope to a group —
 * identical in shape and reasoning to `scope/grants.ts`'s rule 3 for sharing a
 * memory: setting a connection's visibility to `group:X` when the person
 * doing it is not themselves in X would hand out access they do not hold,
 * which is the whole reason cross-group sharing is otherwise safe.
 *
 * Unlike a memory share, there is deliberately no "reached only through a
 * grant" rule (`scope/grants.ts` rule 4) here — a connection has no
 * transitive-share concept, since scope is set once by whoever is doing the
 * configuring, not passed along by someone who merely has access.
 */
export function canWidenConnectionScope(
  setter: Pick<Asker, "groupJids">,
  scope: ResourceScope,
):
  | { readonly allowed: true }
  | { readonly allowed: false; readonly refusal: "target_group_not_joined" } {
  if (scope.kind === "group" && !setter.groupJids.has(scope.groupJid)) {
    return { allowed: false, refusal: "target_group_not_joined" };
  }
  return { allowed: true };
}

/** `internal` is refused outright, mirroring `scope/share.ts`'s treatment of
 * memories: a connection exists to be used by some human audience, so a scope
 * with no human audience at all is never a legitimate configuration for one,
 * and `organisers` is accepted unchanged — see `ResourceScope`'s own
 * definition for why that one is derived from a capability rather than an
 * enumerated list. */
export function isShareableConnectionScope(scope: ResourceScope): boolean {
  return scope.kind !== "internal";
}

/** Re-exported so callers configuring a connection's scope do not need a
 * second import path for the one type they need alongside this module's own
 * exports. */
export type { GrantSubject, ResourceScope };
