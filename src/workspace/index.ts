/**
 * The workspace module's public surface (plan 0005 Phase A). Same barrel
 * discipline `scope/` and `transport/` already follow — nothing outside this
 * module should import `./paths.js`, `./store.js`, `./repository.js`, or
 * `./access.js` directly.
 */
export {
  resolveWithinWorkspace,
  workspaceDirName,
  workspaceRoot,
  type PathValidation,
} from "./paths.js";
export {
  openWorkspaceStore,
  scopeFingerprint,
  WorkspacePathViolationError,
  WorkspaceQuotaExceededError,
  type WorkspaceStore,
} from "./store.js";
export {
  findWorkspaceId,
  getOrCreateWorkspaceId,
  listAllWorkspaces,
  type WorkspaceRow,
} from "./repository.js";
export { canAccessWorkspace } from "./access.js";
export { ambientWorkspaceScope } from "./scope.js";
export { buildWorkspaceSnapshot, restoreWorkspaceSnapshot } from "./backup.js";
