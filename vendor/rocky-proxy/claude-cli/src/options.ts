import type { McpServerConfig, SessionOptions } from '@rocky-proxy/core';

/** Map a rocky-proxy MCP config into the `--mcp-config` / control-protocol entry shape. */
export function mapMcpServer(config: McpServerConfig): Record<string, unknown> {
  if (config.type === 'http' || (config.url && config.type !== 'sse')) {
    return { type: 'http', url: config.url ?? '', headers: config.headers };
  }
  if (config.type === 'sse') {
    return { type: 'sse', url: config.url ?? '', headers: config.headers };
  }
  return { type: 'stdio', command: config.command ?? '', args: config.args, env: config.env };
}

/** The flags that put the CLI into the headless control-protocol mode we drive. */
const BASE_ARGS = [
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
  '--permission-prompt-tool',
  'stdio',
];

/**
 * Build the `claude` argv for a session from provider-agnostic options.
 *
 * Unlike the SDK adapter, this drives the binary directly — so every CLI flag
 * is reachable. We always enable the stream-json + control-protocol mode, then
 * append the configured knobs. `cwd`/`env` are applied at spawn, not as flags.
 */
export function buildClaudeArgs(opts: SessionOptions): string[] {
  const args = [...BASE_ARGS];

  if (opts.model) args.push('--model', opts.model);
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.effort) args.push('--effort', opts.effort);
  // Native fork: resume the source thread AND branch it into a NEW session id.
  // `claude --fork-session` mints a fresh id (Gate-1 verified live on 2.1.206:
  // new id, history carried, source untouched). `forkFrom` is a one-time fork at
  // session start and takes precedence over `resume` (mirrors codex forkFrom>resume).
  if (opts.forkFrom) {
    args.push('--resume', opts.forkFrom, '--fork-session');
  } else {
    if (opts.resume) args.push('--resume', opts.resume);
    if (opts.forkSession) args.push('--fork-session');
  }

  if (opts.allowedTools?.length) args.push('--allowedTools', opts.allowedTools.join(','));
  if (opts.disallowedTools?.length) args.push('--disallowedTools', opts.disallowedTools.join(','));

  if (typeof opts.systemPrompt === 'string') {
    args.push('--system-prompt', opts.systemPrompt);
  } else if (opts.systemPrompt && 'append' in opts.systemPrompt) {
    args.push('--append-system-prompt', opts.systemPrompt.append);
  }

  // Only the caller's MCP servers (Rocky's connectors) may reach the agent — never the user's
  // ambient `~/.claude.json` or a project `.mcp.json`. We ALWAYS pass an explicit `--mcp-config`
  // plus `--strict-mcp-config`, even when the set is empty: strict mode uses *only* the servers
  // from `--mcp-config`, so an empty set means zero MCP servers rather than the user's personal
  // ones leaking into a Rocky chat.
  const mcpServers = Object.fromEntries(
    Object.entries(opts.mcpServers ?? {}).map(([name, cfg]) => [name, mapMcpServer(cfg)])
  );
  args.push('--mcp-config', JSON.stringify({ mcpServers }), '--strict-mcp-config');

  if (opts.agents && Object.keys(opts.agents).length > 0) {
    const agents = Object.fromEntries(
      Object.entries(opts.agents).map(([name, def]) => [
        name,
        { description: def.description, prompt: def.prompt, tools: def.tools, model: def.model },
      ])
    );
    args.push('--agents', JSON.stringify(agents));
  }

  // Escape hatch, `claude-cli`'s own translation of `providerOptions` (the
  // direct-API `claude` provider already spreads this straight onto its SDK
  // options object — see claude/src/options.ts — this adapter has no
  // equivalent options object, only an argv, so each recognized key gets its
  // own explicit CLI-flag mapping instead of a blind spread).
  //
  // `settings`: real, verified flag (`claude --help`: "--settings <file-or-
  // json>  Path to a settings JSON file or a JSON string to load additional
  // settings from"). Accepts either shape here too — a caller may pass an
  // already-serialized string (a file path, or hand-built JSON) or a plain
  // object, which gets JSON.stringify'd. This is the flag a real settings-
  // file-configured sandbox (bubblewrap/Seatbelt/Docker/gVisor tiers,
  // `sandbox.credentials: mask`) is configured through — see plan 0005 Phase
  // 4's own research on why this needed wiring before shell/exec could ship.
  const settings = opts.providerOptions?.settings;
  if (typeof settings === 'string') {
    args.push('--settings', settings);
  } else if (settings && typeof settings === 'object') {
    args.push('--settings', JSON.stringify(settings));
  }

  return args;
}
