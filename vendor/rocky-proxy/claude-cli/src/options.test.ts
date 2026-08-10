import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from './options.js';

/** Pull the value following a flag in an argv array. */
function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('buildClaudeArgs', () => {
  it('always enables the headless control-protocol mode', () => {
    const args = buildClaudeArgs({});
    expect(args).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-prompt-tool',
        'stdio',
      ])
    );
  });

  it('maps model, permission mode, effort, resume and fork', () => {
    const args = buildClaudeArgs({
      model: 'claude-opus-4-8',
      permissionMode: 'plan',
      effort: 'high',
      resume: 'sess-9',
      forkSession: true,
    });
    expect(valueOf(args, '--model')).toBe('claude-opus-4-8');
    expect(valueOf(args, '--permission-mode')).toBe('plan');
    expect(valueOf(args, '--effort')).toBe('high');
    expect(valueOf(args, '--resume')).toBe('sess-9');
    expect(args).toContain('--fork-session');
  });

  it('maps forkFrom to --resume <id> --fork-session (native fork)', () => {
    const args = buildClaudeArgs({ forkFrom: 'src-thread-1' });
    expect(valueOf(args, '--resume')).toBe('src-thread-1');
    expect(args).toContain('--fork-session');
  });

  it('gives forkFrom precedence over resume', () => {
    const args = buildClaudeArgs({ resume: 'plain-resume', forkFrom: 'fork-src' });
    expect(valueOf(args, '--resume')).toBe('fork-src');
    expect(args).not.toContain('plain-resume');
    expect(args).toContain('--fork-session');
  });

  it('joins allowed/disallowed tools and appends system prompt', () => {
    const args = buildClaudeArgs({
      allowedTools: ['Read', 'Bash(git *)'],
      disallowedTools: ['Write'],
      systemPrompt: { append: 'Be terse.' },
    });
    expect(valueOf(args, '--allowedTools')).toBe('Read,Bash(git *)');
    expect(valueOf(args, '--disallowedTools')).toBe('Write');
    expect(valueOf(args, '--append-system-prompt')).toBe('Be terse.');
  });

  it('serializes MCP servers as a --mcp-config JSON string', () => {
    const args = buildClaudeArgs({
      mcpServers: {
        fs: { command: 'mcp-fs', args: ['--root', '/tmp'] },
        api: { type: 'http', url: 'https://example.com', headers: { Authorization: 'x' } },
      },
    });
    const json = JSON.parse(valueOf(args, '--mcp-config')!);
    expect(json).toEqual({
      mcpServers: {
        fs: { type: 'stdio', command: 'mcp-fs', args: ['--root', '/tmp'], env: undefined },
        api: { type: 'http', url: 'https://example.com', headers: { Authorization: 'x' } },
      },
    });
    // Strict mode is always on so the user's ambient MCP servers can't merge in.
    expect(args).toContain('--strict-mcp-config');
  });

  it('always isolates MCP to the caller: strict mode + an explicit (empty) config', () => {
    // No connectors → still pass an empty --mcp-config with --strict-mcp-config, so the user's
    // global ~/.claude.json and any project .mcp.json contribute ZERO servers to a Rocky chat.
    const args = buildClaudeArgs({});
    expect(args).toContain('--strict-mcp-config');
    expect(JSON.parse(valueOf(args, '--mcp-config')!)).toEqual({ mcpServers: {} });
  });

  it('omits optional flags when nothing is configured', () => {
    const args = buildClaudeArgs({});
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--fork-session');
    expect(args).not.toContain('--agents');
  });
});
