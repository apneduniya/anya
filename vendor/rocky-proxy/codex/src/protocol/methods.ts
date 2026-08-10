/**
 * Typed bridge for the Codex `app-server` JSON-RPC surface.
 *
 * `ParamsFor` is derived directly from the generated `ClientRequest` union, so
 * it is always complete after a regen. Responses need a hand-maintained map:
 * `generate-ts` emits per-method `*Response.ts` files but **no** response union
 * keyed by method (Fact A), so {@link CodexResponseMap} is the single place that
 * ties a method name to its response type. Methods absent from the map resolve
 * to `unknown` via {@link ResponseFor}; tighten them as the adapter starts using
 * their results.
 */
import type { ClientRequest, ServerNotification } from './index.js';
import type {
  CancelLoginAccountResponse,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  InitializeResponse,
  LoginAccountResponse,
  LogoutAccountResponse,
  ModelListResponse,
  ThreadCompactStartResponse,
  ThreadForkResponse,
  ThreadResumeResponse,
  ThreadRollbackResponse,
  ThreadStartResponse,
  TurnInterruptResponse,
  TurnStartResponse,
  TurnSteerResponse,
} from './index.js';

/** Every client→server method name (auto-derived from the generated union). */
export type CodexMethod = ClientRequest['method'];

/** Params type for a given method (auto-derived; always complete after a regen). */
export type ParamsFor<M extends CodexMethod> = Extract<ClientRequest, { method: M }>['params'];

/** Every server→client notification method name (auto-derived from the generated union). */
export type NotifMethod = ServerNotification['method'];

/**
 * Params type for a given server notification method, derived directly from the
 * generated `ServerNotification` discriminated union — the exact wire shape, no
 * hand-maintained map. Pair a `method` with its `params` and switch on `method`
 * to get each arm's `params` narrowed to the correct type; this is what makes a
 * wrong field access a compile error instead of a silent runtime `undefined`.
 */
export type NotifParamsFor<M extends NotifMethod> = Extract<
  ServerNotification,
  { method: M }
>['params'];

/**
 * Method → response type. Precise for the methods the adapter consumes the
 * result of; everything else falls through to `unknown` (still callable, just
 * untyped return). Extend as new methods are driven with typed results.
 */
export interface CodexResponseMap {
  initialize: InitializeResponse;
  'thread/start': ThreadStartResponse;
  'thread/resume': ThreadResumeResponse;
  'thread/fork': ThreadForkResponse;
  'thread/rollback': ThreadRollbackResponse;
  'thread/compact/start': ThreadCompactStartResponse;
  'turn/start': TurnStartResponse;
  'turn/steer': TurnSteerResponse;
  'turn/interrupt': TurnInterruptResponse;
  'model/list': ModelListResponse;
  'account/read': GetAccountResponse;
  'account/rateLimits/read': GetAccountRateLimitsResponse;
  'account/login/start': LoginAccountResponse;
  'account/login/cancel': CancelLoginAccountResponse;
  'account/logout': LogoutAccountResponse;
}

/** Response type for a method — precise if mapped, otherwise `unknown`. */
export type ResponseFor<M extends CodexMethod> = M extends keyof CodexResponseMap
  ? CodexResponseMap[M]
  : unknown;
