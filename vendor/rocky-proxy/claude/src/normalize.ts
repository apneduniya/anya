import { buildContextWindow, type RockyEvent, toolUseToEvent, type Usage } from '@rocky-proxy/core';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/** Minimal structural view of an Anthropic content block. */
interface Block {
  type: string;
  [key: string]: unknown;
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function mapUsage(raw: RawUsage | undefined, costUsd?: number): Usage | undefined {
  if (!raw && costUsd === undefined) return undefined;
  const input = raw?.input_tokens;
  const output = raw?.output_tokens;
  const cacheRead = raw?.cache_read_input_tokens;
  const cacheCreate = raw?.cache_creation_input_tokens;
  const total = [input, output, cacheRead, cacheCreate].reduce<number | undefined>(
    (acc, n) => (n === undefined ? acc : (acc ?? 0) + n),
    undefined,
  );
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreate,
    totalTokens: total,
    costUsd,
  };
}

function asBlocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content as Block[]) : [];
}

/** The SDK's usage type uses `number | null`; accept it loosely and coerce. */
type NullableUsage = {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/**
 * Tokens currently in the context window = the input side of the request that
 * produced this message. Output tokens are excluded (not in the window yet).
 */
function contextEvents(usage: NullableUsage | undefined, model?: string): RockyEvent[] {
  if (!usage) return [];
  const used =
    (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const context = buildContextWindow(used, { model });
  return context ? [{ type: 'context', context }] : [];
}

/**
 * Normalize one Claude Agent SDK message into zero or more {@link RockyEvent}s.
 *
 * Text/thinking are emitted from `stream_event` deltas (we force
 * `includePartialMessages`), so the assembled `assistant` message contributes
 * only `tool_call`s — avoiding duplicate text. Anything we do not map becomes a
 * `raw` event so consumers can still reach the native payload 1:1.
 */
export function normalizeClaudeMessage(message: SDKMessage): RockyEvent[] {
  switch (message.type) {
    case 'system':
      return normalizeSystem(message);

    case 'stream_event':
      return normalizeStreamEvent(message);

    case 'assistant': {
      const parent = message.parent_tool_use_id ?? undefined;
      const toolCalls = asBlocks(message.message.content)
        .filter((b) => b.type === 'tool_use')
        .map((b) =>
          toolUseToEvent({ id: String(b.id), name: String(b.name), input: b.input, parentToolUseId: parent }),
        );
      return [...toolCalls, ...contextEvents(message.message.usage, message.message.model)];
    }

    case 'user':
      return asBlocks(message.message.content)
        .filter((b) => b.type === 'tool_result')
        .map((b) => ({
          type: 'tool_result' as const,
          id: String(b.tool_use_id),
          output: b.content,
          isError: b.is_error === true,
        }));

    case 'result': {
      const usage = mapUsage(message.usage, message.total_cost_usd);
      const events: RockyEvent[] = [];
      if (usage) events.push({ type: 'usage', usage });
      events.push({
        type: 'result',
        subtype: message.subtype === 'success' ? 'success' : 'error',
        text: message.subtype === 'success' ? message.result : undefined,
        usage,
        durationMs: message.duration_ms,
        numTurns: message.num_turns,
        isError: message.is_error,
      });
      return events;
    }

    default:
      return [{ type: 'raw', provider: 'claude', data: message }];
  }
}

function normalizeSystem(message: Extract<SDKMessage, { type: 'system' }>): RockyEvent[] {
  switch (message.subtype) {
    case 'init':
      return [
        {
          type: 'session_init',
          sessionId: message.session_id,
          model: message.model,
          cwd: message.cwd,
          tools: message.tools,
          slashCommands: message.slash_commands,
          agents: message.agents,
          skills: message.skills,
          mcpServers: message.mcp_servers,
          account: { apiKeySource: message.apiKeySource },
        },
      ];

    case 'compact_boundary':
      return [{ type: 'compact_boundary', reason: message.compact_metadata?.trigger }];

    case 'commands_changed':
      return [
        {
          type: 'commands_changed',
          slashCommands: (message.commands ?? []).map((c) =>
            typeof c === 'string' ? c : String((c as { name?: string }).name ?? ''),
          ),
        },
      ];

    case 'task_started':
      return [{ type: 'subagent', phase: 'started', agentId: message.task_id }];

    case 'task_updated':
      return [{ type: 'subagent', phase: 'update', agentId: message.task_id }];

    case 'task_notification':
      return [
        {
          type: 'subagent',
          phase: 'completed',
          agentId: message.task_id,
          detail: message.summary,
        },
      ];

    default:
      return [{ type: 'raw', provider: 'claude', data: message }];
  }
}

function normalizeStreamEvent(
  message: Extract<SDKMessage, { type: 'stream_event' }>,
): RockyEvent[] {
  const event = message.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } };
  if (event.type !== 'content_block_delta' || !event.delta) return [];
  if (event.delta.type === 'text_delta' && event.delta.text) {
    return [{ type: 'text_delta', text: event.delta.text }];
  }
  if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
    return [{ type: 'thinking_delta', text: event.delta.thinking }];
  }
  return [];
}
