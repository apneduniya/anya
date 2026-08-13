/**
 * The scope module's public surface (plan 0001 Phase 1).
 *
 * Nothing outside this module should import from `./types.js`, `./derive.js`
 * or `./visible.js` directly — same barrel discipline `transport/` and
 * `identity/` already follow, so the internal file layout can change without
 * a repo-wide import rewrite.
 *
 * Phase 1 deliberately changes **no call site**: `memory/`, `archive/` and
 * `agent/` still use their own hand-written predicates. Phase 2 switches them
 * over, one at a time, so any behaviour change is attributable to a single
 * commit rather than arriving mixed in with the module that introduced it.
 */
export { deriveTurnScope, type DeriveTurnScopeInput } from "./derive.js";
export { isEntitled, roomAllows, visibleTo } from "./visible.js";
export {
  canShare,
  grantedIntoGroup,
  grantedToAsker,
  type GrantAsker,
  insertGrant,
  loadGrantsFor,
  revokeGrantsForResource,
  type GrantResourceKind,
  type InsertGrantInput,
  type ShareDecision,
  type ShareRefusal,
  type ShareRequest,
} from "./grants.js";
export {
  parseScope,
  resourceScopeOf,
  serializeScope,
  type Asker,
  type Grant,
  type GrantSubject,
  type ResourceScope,
  type SerializedScope,
  type TurnScope,
} from "./types.js";
export {
  resolveShareTarget,
  shareMemory,
  type ShareFailure,
  type ShareMemoryInput,
  type ShareOutcome,
  type ShareTarget,
} from "./share.js";
export { describeAudience, type AudienceResult } from "./audience.js";
