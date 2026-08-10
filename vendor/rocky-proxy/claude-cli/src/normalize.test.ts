import { describe, expect, it } from 'vitest';
import { normalizeClaudeMessage } from './normalize.js';
import type { StreamMessage } from './protocol.js';

// Fixtures are partial but structurally faithful; cast to the wire union.
const asMsg = (m: unknown) => m as StreamMessage;

describe('normalizeClaudeMessage (raw CLI stream-json)', () => {
  it('maps system/init to session_init', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        model: 'claude-opus-4-8',
        cwd: '/tmp',
        tools: ['Read', 'Bash'],
        slash_commands: ['init'],
        agents: ['code-reviewer'],
        skills: ['pdf'],
        mcp_servers: [{ name: 'fs', status: 'connected' }],
        apiKeySource: 'oauth',
      }),
    );
    expect(events).toEqual([
      {
        type: 'session_init',
        sessionId: 'sess-1',
        model: 'claude-opus-4-8',
        cwd: '/tmp',
        tools: ['Read', 'Bash'],
        slashCommands: ['init'],
        agents: ['code-reviewer'],
        skills: ['pdf'],
        mcpServers: [{ name: 'fs', status: 'connected' }],
        account: { apiKeySource: 'oauth' },
      },
    ]);
  });

  it('maps a text_delta stream event', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
      }),
    );
    expect(events).toEqual([{ type: 'text_delta', text: 'Hello' }]);
  });

  it('maps a thinking_delta stream event', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
      }),
    );
    expect(events).toEqual([{ type: 'thinking_delta', text: 'hmm' }]);
  });

  it('maps assistant tool_use to tool_call and ignores text blocks', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'text', text: 'already streamed' },
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/a.txt' } },
          ],
        },
      }),
    );
    expect(events).toEqual([
      { type: 'tool_call', id: 'tu-1', name: 'Read', input: { file_path: '/a.txt' }, parentToolUseId: undefined },
    ]);
  });

  it('emits a context event from assistant usage (input + cache = window occupancy)', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          model: 'claude-opus-4-8',
          usage: { input_tokens: 20_000, output_tokens: 500, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 5_000 },
          content: [{ type: 'text', text: 'hi' }],
        },
      }),
    );
    // 20k + 25k + 5k = 50k of a 200k window = 25%; output tokens excluded.
    expect(events).toEqual([{ type: 'context', context: { usedTokens: 50_000, maxTokens: 200_000, usedPercent: 25 } }]);
  });

  it('maps user tool_result', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file body', is_error: false }],
        },
      }),
    );
    expect(events).toEqual([{ type: 'tool_result', id: 'tu-1', output: 'file body', isError: false }]);
  });

  it('maps a successful result with usage and cost', () => {
    const events = normalizeClaudeMessage(
      asMsg({
        type: 'result',
        subtype: 'success',
        result: 'done',
        is_error: false,
        num_turns: 2,
        duration_ms: 1234,
        total_cost_usd: 0.05,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10 },
      }),
    );
    expect(events[0]).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        cacheCreationTokens: undefined,
        totalTokens: 160,
        costUsd: 0.05,
      },
    });
    expect(events[1]).toMatchObject({ type: 'result', subtype: 'success', text: 'done', isError: false });
  });

  it('maps compact_boundary and commands_changed', () => {
    expect(normalizeClaudeMessage(asMsg({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }))).toEqual([
      { type: 'compact_boundary', reason: 'auto' },
    ]);
    expect(
      normalizeClaudeMessage(asMsg({ type: 'system', subtype: 'commands_changed', commands: ['init', { name: 'review' }] })),
    ).toEqual([{ type: 'commands_changed', slashCommands: ['init', 'review'] }]);
  });

  it('falls back to a raw event for unmapped messages', () => {
    const events = normalizeClaudeMessage(asMsg({ type: 'system', subtype: 'thinking_tokens' }));
    expect(events[0]).toMatchObject({ type: 'raw', provider: 'claude-cli' });
  });
});
