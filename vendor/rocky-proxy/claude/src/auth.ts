import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  type AuthController,
  type AuthStatus,
  type LoginOptions,
  type LoginStart,
  type RateLimits,
  RockyError,
  withClaudeProfile,
} from '@rocky-proxy/core';

const _run = promisify(execFile);
const run = (args: string[], opts?: { timeout?: number; env?: NodeJS.ProcessEnv }) =>
  _run('claude', args, { ...opts, env: withClaudeProfile(opts?.env) });

/** Shape of `claude auth status --json`. */
interface ClaudeStatusJson {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
}

const POLL_INTERVAL_MS = 1500;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

/**
 * Drives Claude Code's own authentication on the local machine.
 *
 * Two routes, matching what the Claude CLI actually supports:
 * - **API key** — the guaranteed path; injected into spawned sessions.
 * - **Subscription** — `claude auth login` opens the system browser and completes
 *   via a localhost callback (it does not emit a code to relay). rocky-proxy
 *   launches it and detects completion by polling `claude auth status --json`.
 *
 * Status is read from `claude auth status --json` (structured: account email,
 * org, plan). Claude's CLI does not expose rate-limit windows, so
 * {@link rateLimits} returns `undefined`.
 */
export class ClaudeAuthController implements AuthController {
  private apiKey: string | undefined = process.env.ANTHROPIC_API_KEY;
  private loginProc: ChildProcess | undefined;

  /** The key to inject into spawned sessions, if the user supplied one. */
  getApiKey(): string | undefined {
    return this.apiKey;
  }

  async status(): Promise<AuthStatus> {
    if (this.apiKey) {
      return { authenticated: true, method: 'apiKey', detail: 'Using ANTHROPIC_API_KEY' };
    }
    try {
      const { stdout } = await run(['auth', 'status', '--json'], { timeout: 15_000 });
      const parsed = parseStatus(stdout);
      if (!parsed) return { authenticated: false, detail: stdout.trim() };
      if (!parsed.loggedIn) return { authenticated: false, detail: 'Not logged in.' };
      const method =
        parsed.apiProvider && parsed.apiProvider !== 'firstParty' ? 'apiKey' : 'subscription';
      return {
        authenticated: true,
        method,
        account: {
          email: parsed.email,
          organization: parsed.orgName,
          subscriptionType: parsed.subscriptionType,
          backend: parsed.apiProvider,
        },
        detail: [parsed.authMethod, parsed.subscriptionType].filter(Boolean).join(' · '),
      };
    } catch (error) {
      return { authenticated: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async startLogin(options?: LoginOptions): Promise<LoginStart> {
    const status = await this.status();
    if (status.authenticated) return { kind: 'complete', status };

    if (options?.method === 'apiKey') {
      return {
        kind: 'apiKey',
        instructions: 'Paste an Anthropic API key (Console billing) — kept only in this process.',
      };
    }

    // Subscription / SSO: the CLI opens a browser and finishes via localhost
    // callback. Launch it; the UI then awaits completion by polling status.
    this.loginProc?.kill();
    this.loginProc = spawn('claude', ['auth', 'login', '--claudeai'], {
      stdio: 'ignore',
      detached: false,
      env: withClaudeProfile(),  // spawn() has no wrapper; apply explicitly
    });
    return {
      kind: 'browser',
      instructions:
        'A browser window is opening to sign in to your Claude account. ' +
        'Complete sign-in there — this page will update automatically.',
    };
  }

  async awaitLogin(_loginId?: string, signal?: AbortSignal): Promise<AuthStatus> {
    const deadline = LOGIN_TIMEOUT_MS / POLL_INTERVAL_MS;
    for (let i = 0; i < deadline; i++) {
      if (signal?.aborted) throw new RockyError('Login wait aborted.', 'aborted');
      const status = await this.status();
      if (status.authenticated) {
        this.loginProc = undefined;
        return status;
      }
      await delay(POLL_INTERVAL_MS, signal);
    }
    return { authenticated: false, detail: 'Login timed out. Try again.' };
  }

  async cancelLogin(_loginId?: string): Promise<void> {
    this.loginProc?.kill();
    this.loginProc = undefined;
  }

  async setApiKey(key: string): Promise<AuthStatus> {
    this.apiKey = key.trim();
    return { authenticated: true, method: 'apiKey' };
  }

  async rateLimits(): Promise<RateLimits | undefined> {
    // Claude's CLI does not expose subscription rate-limit windows.
    return undefined;
  }

  async logout(): Promise<void> {
    this.apiKey = undefined;
    this.loginProc?.kill();
    this.loginProc = undefined;
    try {
      await run(['auth', 'logout'], { timeout: 15_000 });
    } catch {
      // Best-effort; the API-key path has no CLI session to clear.
    }
  }
}

function parseStatus(stdout: string): ClaudeStatusJson | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return JSON.parse(trimmed) as ClaudeStatusJson;
  } catch {
    return undefined;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new RockyError('Login wait aborted.', 'aborted'));
      },
      { once: true },
    );
  });
}
