import type { AccountInfo, RateLimits } from './usage.js';

export interface AuthStatus {
  authenticated: boolean;
  method?: 'subscription' | 'apiKey' | 'token' | 'unknown';
  account?: AccountInfo;
  /** Human-readable detail (e.g. raw CLI status output). */
  detail?: string;
}

/** Login mechanisms a provider's {@link AuthController} can drive. */
export type LoginMethod = 'apiKey' | 'deviceCode' | 'browser';

export interface LoginOptions {
  /**
   * Which mechanism to use. Defaults to the provider's preferred interactive
   * flow (device-code for Codex, browser for Claude subscription).
   */
  method?: LoginMethod;
}

/**
 * The result of starting a login. The caller (UI) acts on `kind`:
 * - `url`: show `url` (and `verificationCode` if present). The user opens it and
 *   authorizes; the flow completes asynchronously — poll {@link AuthController.status}
 *   or await {@link AuthController.awaitLogin}. `loginId` correlates the pending login.
 * - `browser`: the provider opened the system browser itself; there is nothing to
 *   display. Completion is detected by polling status / {@link AuthController.awaitLogin}.
 * - `apiKey`: the caller must collect a key and call {@link AuthController.setApiKey}.
 * - `complete`: already authenticated; nothing more to do.
 */
export type LoginStart =
  | { kind: 'url'; url: string; instructions?: string; verificationCode?: string; loginId?: string }
  | { kind: 'browser'; instructions?: string }
  | { kind: 'apiKey'; instructions?: string }
  | { kind: 'complete'; status: AuthStatus };

/**
 * Orchestrates a provider's own login on the user's machine. rocky-proxy never
 * stores credentials itself — it drives the CLI/backend login and reads its
 * status, so the UI can present a full login flow without the user touching the CLI.
 */
export interface AuthController {
  status(): Promise<AuthStatus>;
  startLogin(options?: LoginOptions): Promise<LoginStart>;
  /**
   * Block until an in-flight `url`/`browser` login finishes (success or failure),
   * resolving with the resulting status. `loginId` targets a specific pending
   * login when the provider issued one. Implementations may poll or wait on a
   * backend completion signal; honor `signal` to abort the wait.
   */
  awaitLogin(loginId?: string, signal?: AbortSignal): Promise<AuthStatus>;
  /** Abandon an in-flight `url`/`browser` login. */
  cancelLogin(loginId?: string): Promise<void>;
  /** Authenticate with an API key. */
  setApiKey(key: string): Promise<AuthStatus>;
  /** Current subscription rate limits, if the provider exposes them. */
  rateLimits(): Promise<RateLimits | undefined>;
  logout(): Promise<void>;
}
