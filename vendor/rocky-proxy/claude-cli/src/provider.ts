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
import { ClaudeCliAuthController } from './auth.js';
import { ClaudeCliSession } from './session.js';

const run = promisify(execFile);

/**
 * The Claude Code provider that drives the local `claude` binary directly
 * (stream-json + control protocol, no Agent SDK). Registered with the facade as
 * `'claude-cli'`, alongside the SDK-backed `'claude'` provider.
 */
export class ClaudeCliProvider implements AgentProvider {
  readonly id = 'claude-cli';
  readonly auth = new ClaudeCliAuthController();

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
      // Unique to the direct-CLI path: 5-hour / weekly windows via `get_usage`.
      rateLimits: true,
      reasoningEffort: false,
      // Per-segment context breakdown (system/tools/MCP/messages) is not yet
      // implemented — the binary's control protocol does not currently expose a
      // get_context subtype. Set to true once M4.3 verification confirms support.
      contextBreakdown: false,
      mcpRuntime: true,
      // Image input via content blocks is forwarded to the binary's stream-json
      // channel. The CLI accepts the same MessageParam.content union as the SDK.
      imageInput: true,
      // Native fork via `--resume <id> --fork-session` (Gate-1 verified: mints a
      // fresh session id, carries history, leaves the source intact). SAFETY
      // INVARIANT: this flag also gates session-manager.fork(), but that call
      // short-circuits when the session exposes no live fork() method — and
      // ClaudeCliSession implements none — so no in-process fork is enabled.
      // rollback/compact stay false (no rewind/manual-compact RPC on this path;
      // those capability flags have no runtime consumers). Re-audit session-manager
      // fork() if a live ClaudeCliSession.fork() is ever added.
      nativeFork: true,
      // `--resume <id>` reads a cwd-scoped transcript (~/.claude/projects/<cwd-slug>/),
      // so a fork into a different worktree can't resume the source — callers must
      // fall back to the transcript-clone fork when the fork's cwd differs.
      nativeForkCwdScoped: true,
      rollback: false,
      compact: false,
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      // Unlike the SDK adapter, we require a real `claude` on PATH — there is no
      // bundled fallback binary here.
      await run('claude', ['--version'], { timeout: 15_000 });
      return true;
    } catch {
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
    return new ClaudeCliSession(merged, handlers.onPermission ?? denyAll);
  }
}
