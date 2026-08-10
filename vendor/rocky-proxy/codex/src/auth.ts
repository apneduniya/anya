import {
  type AuthController,
  type AuthStatus,
  type LoginOptions,
  type LoginStart,
  type RateLimits,
  type RateLimitWindow,
  RockyError,
} from '@rocky-proxy/core';
import { CodexRpcClient } from './jsonrpc.js';
import type {
  AccountLoginCompletedNotification,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  LoginAccountResponse,
  RateLimitSnapshot,
  RateLimitWindowSnapshot,
} from './protocol.js';

const CLIENT_INFO = { name: 'rocky-proxy', title: null, version: '0.1.0' } as const;

interface PendingLogin {
  promise: Promise<AuthStatus>;
  settle: (status: AuthStatus) => void;
  fail: (error: unknown) => void;
}

/**
 * Drives Codex authentication on the local machine over the `codex app-server`
 * JSON-RPC peer — the same interface the Codex UI uses. This gives rocky-proxy
 * the full ChatGPT device-code relay (we surface the verification URL + code,
 * the user authorizes anywhere, and the server pushes `account/login/completed`),
 * plus the account's real subscription rate-limit windows.
 *
 * A single app-server connection is created lazily and reused across calls.
 */
export class CodexAuthController implements AuthController {
  private client: CodexRpcClient | undefined;
  private connecting: Promise<CodexRpcClient> | undefined;
  private readonly pending = new Map<string, PendingLogin>();
  private latestRateLimits: RateLimits | undefined;

  /** Lazily spawn + initialize the app-server connection, reusing it thereafter. */
  private async rpc(): Promise<CodexRpcClient> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const client = new CodexRpcClient('codex', ['app-server']);
      client.onNotification((method, params) => this.onNotification(method, params));
      await client.request('initialize', { clientInfo: CLIENT_INFO, capabilities: null });
      client.notify('initialized');
      this.client = client;
      return client;
    })();
    try {
      return await this.connecting;
    } catch (error) {
      this.connecting = undefined;
      throw error;
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === 'account/login/completed') {
      const note = params as AccountLoginCompletedNotification;
      const finish = (entry: PendingLogin) => {
        if (note.success) void this.status().then(entry.settle, entry.fail);
        else entry.settle({ authenticated: false, detail: note.error ?? 'Login failed.' });
      };
      if (note.loginId && this.pending.has(note.loginId)) {
        finish(this.pending.get(note.loginId)!);
      } else {
        // No id correlation available — settle any waiter.
        for (const entry of this.pending.values()) finish(entry);
      }
    } else if (method === 'account/rateLimits/updated') {
      const snap = (params as { rateLimits?: RateLimitSnapshot }).rateLimits;
      if (snap) this.latestRateLimits = mapRateLimits(snap);
    }
  }

  async status(): Promise<AuthStatus> {
    try {
      const client = await this.rpc();
      const { account } = await client.request<GetAccountResponse>('account/read', {});
      if (!account) return { authenticated: false, detail: 'Not signed in to Codex.' };
      if (account.type === 'chatgpt') {
        return {
          authenticated: true,
          method: 'subscription',
          account: { email: account.email, subscriptionType: account.planType, backend: 'chatgpt' },
          detail: `ChatGPT · ${account.planType}`,
        };
      }
      if (account.type === 'apiKey') {
        return { authenticated: true, method: 'apiKey', detail: 'Using API key.' };
      }
      return { authenticated: true, method: 'unknown', detail: account.type };
    } catch (error) {
      return {
        authenticated: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async startLogin(options?: LoginOptions): Promise<LoginStart> {
    const status = await this.status();
    if (status.authenticated) return { kind: 'complete', status };

    if (options?.method === 'apiKey') {
      return {
        kind: 'apiKey',
        instructions: 'Paste an OpenAI API key. It is sent to the local Codex app-server only.',
      };
    }

    const client = await this.rpc();

    if (options?.method === 'browser') {
      const res = await client.request<LoginAccountResponse>('account/login/start', {
        type: 'chatgpt',
      });
      if (res.type !== 'chatgpt')
        throw new RockyError('Unexpected login response from Codex.', 'login_failed');
      this.track(res.loginId);
      return {
        kind: 'url',
        url: res.authUrl,
        loginId: res.loginId,
        instructions: 'Open this URL to sign in with ChatGPT. This page completes automatically.',
      };
    }

    const res = await client.request<LoginAccountResponse>('account/login/start', {
      type: 'chatgptDeviceCode',
    });
    if (res.type !== 'chatgptDeviceCode') {
      throw new RockyError('Unexpected login response from Codex.', 'login_failed');
    }
    this.track(res.loginId);
    return {
      kind: 'url',
      url: res.verificationUrl,
      verificationCode: res.userCode,
      loginId: res.loginId,
      instructions:
        'Open the URL, sign in, and enter the code shown. This completes automatically.',
    };
  }

  /** Register a pending login keyed by id so the completion notification can settle it. */
  private track(loginId: string): void {
    let settle!: (status: AuthStatus) => void;
    let fail!: (error: unknown) => void;
    const promise = new Promise<AuthStatus>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    this.pending.set(loginId, { promise, settle, fail });
  }

  async awaitLogin(loginId?: string, signal?: AbortSignal): Promise<AuthStatus> {
    const entry = loginId ? this.pending.get(loginId) : [...this.pending.values()][0];
    if (!entry) return this.status();
    try {
      if (!signal) return await entry.promise;
      return await Promise.race([
        entry.promise,
        new Promise<AuthStatus>((_, reject) => {
          if (signal.aborted) reject(new RockyError('Login wait aborted.', 'aborted'));
          signal.addEventListener(
            'abort',
            () => reject(new RockyError('Login wait aborted.', 'aborted')),
            {
              once: true,
            }
          );
        }),
      ]);
    } finally {
      if (loginId) this.pending.delete(loginId);
    }
  }

  async cancelLogin(loginId?: string): Promise<void> {
    const id = loginId ?? [...this.pending.keys()][0];
    if (!id) return;
    const entry = this.pending.get(id);
    this.pending.delete(id);
    entry?.settle({ authenticated: false, detail: 'Login cancelled.' });
    try {
      const client = await this.rpc();
      await client.request('account/login/cancel', { loginId: id });
    } catch {
      // Best-effort; the pending waiter is already settled.
    }
  }

  async setApiKey(key: string): Promise<AuthStatus> {
    const client = await this.rpc();
    await client.request<LoginAccountResponse>('account/login/start', {
      type: 'apiKey',
      apiKey: key.trim(),
    });
    return this.status();
  }

  async rateLimits(): Promise<RateLimits | undefined> {
    try {
      const client = await this.rpc();
      const res = await client.request<GetAccountRateLimitsResponse>(
        'account/rateLimits/read',
        undefined
      );
      this.latestRateLimits = mapRateLimits(res.rateLimits);
      return this.latestRateLimits;
    } catch {
      return this.latestRateLimits;
    }
  }

  async logout(): Promise<void> {
    try {
      const client = await this.rpc();
      await client.request('account/logout', undefined);
    } catch {
      // Best-effort.
    } finally {
      this.latestRateLimits = undefined;
      this.client?.close();
      this.client = undefined;
      this.connecting = undefined;
    }
  }
}

/** Derive a friendly window label from its duration in minutes. */
export function windowLabel(minutes: number | null, fallback: string): string {
  if (minutes == null) return fallback;
  if (minutes % 10080 === 0) return minutes === 10080 ? 'weekly' : `${minutes / 10080}w`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function mapWindow(
  w: RateLimitWindowSnapshot | null,
  fallback: string
): RateLimitWindow | undefined {
  if (!w) return undefined;
  return {
    usedPercent: w.usedPercent,
    windowMinutes: w.windowDurationMins ?? undefined,
    resetsAt: w.resetsAt ?? undefined,
    label: windowLabel(w.windowDurationMins, fallback),
  };
}

export function mapRateLimits(snap: RateLimitSnapshot): RateLimits {
  return {
    primary: mapWindow(snap.primary, 'primary'),
    secondary: mapWindow(snap.secondary, 'weekly'),
    credits: snap.credits
      ? {
          hasCredits: snap.credits.hasCredits,
          unlimited: snap.credits.unlimited,
          balance: snap.credits.balance ?? undefined,
        }
      : undefined,
    planType: snap.planType ?? undefined,
  };
}
