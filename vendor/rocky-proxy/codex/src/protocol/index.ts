/**
 * The Codex `app-server` protocol surface for the version pinned in
 * `package.json` (codex-cli 0.142.5).
 *
 * `generated/**` is emitted verbatim by `codex app-server generate-ts` — run
 * `pnpm codex:regen-protocol` after a Codex version bump and commit the diff.
 * NEVER hand-edit `generated/**`. This module is the stable import surface the
 * adapter uses: the full `v2/` type set plus the top-level request/notification
 * unions and the handful of top-level params/response types the adapter needs.
 *
 * The top-level and `v2/` trees share five type names
 * (`ExecPolicyAmendment`, `NetworkPolicyAmendment`, `NetworkPolicyRuleAction`,
 * `SessionSource`, `WebSearchAction`); those resolve to the `v2/` definitions
 * here because only `v2/` is re-exported wholesale.
 */
export * from './generated/v2/index.js';
export type {
  ApplyPatchApprovalParams,
  ApplyPatchApprovalResponse,
  AuthMode,
  ClientInfo,
  ClientNotification,
  ClientRequest,
  ContentItem,
  ExecCommandApprovalParams,
  ExecCommandApprovalResponse,
  FuzzyFileSearchParams,
  FuzzyFileSearchResponse,
  GetAuthStatusParams,
  GetAuthStatusResponse,
  GetConversationSummaryParams,
  GetConversationSummaryResponse,
  GitDiffToRemoteParams,
  GitDiffToRemoteResponse,
  ImageDetail,
  InitializeCapabilities,
  InitializeParams,
  InitializeResponse,
  RequestId,
  ServerNotification,
  ServerRequest,
} from './generated/index.js';
