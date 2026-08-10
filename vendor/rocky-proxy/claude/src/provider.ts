import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  type AgentProvider,
  type AgentSession,
  denyAll,
  type ProviderCapabilities,
  type SessionHandlers,
  type SessionOptions,
} from '@rocky-proxy/core';
import { ClaudeAuthController } from './auth.js';
import { ClaudeSession } from './session.js';

const run = promisify(execFile);

/** The Claude Code provider. Registered with the SDK facade as `'claude'`. */
export class ClaudeProvider implements AgentProvider {
  readonly id = 'claude';
  readonly auth = new ClaudeAuthController();

  capabilities(): ProviderCapabilities {
    return {
      streamingDeltas: true,
      mcp: true,
      skills: true,
      // Claude receives skills as injected `<skill>` text, not native items.
      nativeSkills: false,
      subagents: true,
      cost: true,
      fork: true,
      loginMethods: ['browser', 'apiKey'],
      rateLimits: false,
      reasoningEffort: false,
      contextBreakdown: false,
      mcpRuntime: true,
      imageInput: true,
      // Native fork via the Agent SDK's forkSession (resume + branch). Parity
      // with claude-cli; this SDK provider is not routed in prod. rollback/compact
      // stay false — no rewind/manual-compaction RPC on this path.
      nativeFork: true,
      // The SDK maps forkFrom → resume, which is cwd-scoped like the CLI. Moot in
      // prod (this adapter isn't routed and has no live fork()), but kept truthful.
      nativeForkCwdScoped: true,
      rollback: false,
      compact: false,
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      await run('claude', ['--version'], { timeout: 15_000 });
      return true;
    } catch {
      // The Agent SDK also bundles a binary, so absence of a PATH `claude` is
      // not necessarily fatal — but we report it for the UI's readiness check.
      return false;
    }
  }

  async createSession(
    options: SessionOptions,
    handlers: SessionHandlers = {}
  ): Promise<AgentSession> {
    const apiKey = this.auth.getApiKey();
    const merged: SessionOptions = apiKey
      ? { ...options, env: { ...options.env, ANTHROPIC_API_KEY: apiKey } }
      : options;
    return new ClaudeSession(merged, handlers.onPermission ?? denyAll);
  }
}
