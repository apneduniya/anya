import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { type McpServerConfig, type SessionOptions, withClaudeProfile } from '@rocky-proxy/core';

type ClaudeMcpConfig = NonNullable<Options['mcpServers']>[string];

/** Translate a rocky-proxy MCP config into the Claude Agent SDK's shape. */
export function mapMcpServer(config: McpServerConfig): ClaudeMcpConfig {
  if (config.type === 'http' || (config.url && config.type !== 'sse')) {
    return { type: 'http', url: config.url ?? '', headers: config.headers };
  }
  if (config.type === 'sse') {
    return { type: 'sse', url: config.url ?? '', headers: config.headers };
  }
  return {
    type: 'stdio',
    command: config.command ?? '',
    args: config.args,
    env: config.env,
  };
}

/**
 * Map provider-agnostic {@link SessionOptions} onto Claude Agent SDK `Options`.
 *
 * The dynamic pieces (`prompt`, `canUseTool`, `abortController`) are attached by
 * the session, not here. `includePartialMessages` is forced on so we receive
 * token-level deltas. `providerOptions` is spread last as an escape hatch.
 */
export function mapClaudeOptions(opts: SessionOptions): Options {
  const mapped: Options = {
    includePartialMessages: true,
  };

  if (opts.cwd !== undefined) mapped.cwd = opts.cwd;
  if (opts.model !== undefined) mapped.model = opts.model;
  if (opts.permissionMode !== undefined) mapped.permissionMode = opts.permissionMode;
  if (opts.allowedTools !== undefined) mapped.allowedTools = opts.allowedTools;
  if (opts.disallowedTools !== undefined) mapped.disallowedTools = opts.disallowedTools;
  if (opts.skills !== undefined) mapped.skills = opts.skills;
  if (opts.effort !== undefined) (mapped as Record<string, unknown>).effort = opts.effort;
  // forkFrom = native fork: resume the source session and branch into a new one;
  // takes precedence over resume. (This SDK adapter is not routed in prod — the
  // Claude UI path runs on claude-cli — but kept at parity.)
  if (opts.forkFrom !== undefined) {
    mapped.resume = opts.forkFrom;
    mapped.forkSession = true;
  } else {
    if (opts.resume !== undefined) mapped.resume = opts.resume;
    if (opts.forkSession !== undefined) mapped.forkSession = opts.forkSession;
  }

  if (opts.mcpServers !== undefined) {
    mapped.mcpServers = Object.fromEntries(
      Object.entries(opts.mcpServers).map(([name, cfg]) => [name, mapMcpServer(cfg)])
    );
  }

  if (opts.agents !== undefined) {
    mapped.agents = Object.fromEntries(
      Object.entries(opts.agents).map(([name, def]) => [
        name,
        { description: def.description, prompt: def.prompt, tools: def.tools, model: def.model },
      ])
    );
  }

  if (typeof opts.systemPrompt === 'string') {
    mapped.systemPrompt = opts.systemPrompt;
  } else if (opts.systemPrompt && 'append' in opts.systemPrompt) {
    mapped.systemPrompt = {
      type: 'preset',
      preset: 'claude_code',
      append: opts.systemPrompt.append,
    };
  }

  // Always inject CLAUDE_CONFIG_DIR so the Agent SDK's spawned subprocess uses
  // the currently active claude-profiles profile, not a stale env var from startup.
  mapped.env = withClaudeProfile(opts.env) as Record<string, string>;

  return { ...mapped, ...(opts.providerOptions as Partial<Options> | undefined) };
}
