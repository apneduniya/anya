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
import { CodexAuthController } from './auth.js';
import { CodexSession } from './session.js';

const run = promisify(execFile);

/** The OpenAI Codex provider. Registered with the SDK facade as `'codex'`. */
export class CodexProvider implements AgentProvider {
  readonly id = 'codex';
  readonly auth = new CodexAuthController();

  capabilities(): ProviderCapabilities {
    return {
      streamingDeltas: true,
      mcp: true,
      skills: false,
      // Native `skill` UserInput delivery is not yet live-verified; skills ride as
      // injected text until then (flip to true once the Codex native path is proven).
      nativeSkills: false,
      subagents: true,
      cost: false,
      // Native `thread/fork` produces a new session with the source thread's real
      // history (see CodexSession.fork), so a "Fork" action is genuinely supported.
      fork: true,
      loginMethods: ['deviceCode', 'browser', 'apiKey'],
      rateLimits: true,
      reasoningEffort: true,
      contextBreakdown: false,
      // Codex MCP servers are configured via ~/.codex/config.toml; the
      // app-server protocol exposes no live RPC for adding/removing them.
      mcpRuntime: false,
      // Codex app-server accepts images as `localImage`/`image` UserInput items
      // (verified against codex-cli 0.142.5 + a live round-trip on gpt-5.4-mini);
      // the adapter stages images to disk and sends `localImage`.
      imageInput: true,
      // Native thread ops: thread/fork (real-history fork), thread/rollback (rewind),
      // thread/compact/start (manual compaction). See CodexSession.
      nativeFork: true,
      // thread/fork is an app-server RPC over a cwd-independent, symlinked thread
      // store, so a fork can land in a different worktree and still resume.
      nativeForkCwdScoped: false,
      rollback: true,
      compact: true,
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      await run('codex', ['--version'], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  }

  createSession(options: SessionOptions, handlers: SessionHandlers = {}): Promise<AgentSession> {
    return CodexSession.start(options, handlers.onPermission ?? denyAll);
  }
}
