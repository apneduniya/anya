import { buildContextWindow, type RockyEvent, toolUseToEvent, type Usage } from '@rocky-proxy/core';
import type {
  AssistantMessage,
  ContentBlock,
  RawUsage,
  ResultMessage,
  StreamEventMessage,
  StreamMessage,
  SystemInitMessage,
  SystemOtherMessage,
  UserStreamMessage,
} from './protocol.js';

function mapUsage(raw: RawUsage | undefined, costUsd?: number): Usage | undefined {
  if (!raw && costUsd === undefined) return undefined;
  const input = raw?.input_tokens;
  const output = raw?.output_tokens;
  const cacheRead = raw?.cache_read_input_tokens;
  const cacheCreate = raw?.cache_creation_input_tokens;
  const total = [input, output, cacheRead, cacheCreate].reduce<number | undefined>(
    (acc, n) => (n === undefined ? acc : (acc ?? 0) + n),
    undefined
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

function asBlocks(content: unknown): ContentBlock[] {
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

/**
 * Tokens currently occupying the context window = the input side of the request
 * that produced this message (prompt + cached + freshly-cached). Output tokens
 * are excluded: they aren't in the window until the next turn echoes them back.
 */
function contextEvents(usage: RawUsage | undefined, model?: string): RockyEvent[] {
  if (!usage) return [];
  const used =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
  const context = buildContextWindow(used, { model });
  return context ? [{ type: 'context', context }] : [];
}

/**
 * Normalize one raw CLI stream-json message into zero or more {@link RockyEvent}s.
 *
 * Identical mapping to the SDK-backed adapter — the CLI emits the same message
 * shapes the SDK passes through. Text/thinking come from `stream_event` deltas
 * (we pass `--include-partial-messages`), so the assembled `assistant` message
 * contributes only `tool_call`s, avoiding duplicate text. Unmapped messages
 * become a `raw` event so consumers can still reach the native payload 1:1.
 */
export function normalizeClaudeMessage(message: StreamMessage): RockyEvent[] {
  switch (message.type) {
    case 'system':
      return normalizeSystem(message);

    case 'stream_event':
      return normalizeStreamEvent(message);

    case 'assistant':
      return normalizeAssistant(message);

    case 'user':
      return normalizeUser(message);

    case 'result':
      return normalizeResult(message);

    default:
      return [{ type: 'raw', provider: 'claude-cli', data: message }];
  }
}

function normalizeAssistant(message: AssistantMessage): RockyEvent[] {
  const parent = message.parent_tool_use_id ?? undefined;
  const toolCalls = asBlocks(message.message.content)
    .filter((b) => b.type === 'tool_use')
    .map((b) =>
      toolUseToEvent({
        id: String(b.id),
        name: String(b.name),
        input: b.input,
        parentToolUseId: parent,
      })
    );
  // Every assistant message carries the usage of the request that produced it,
  // so occupancy updates live as tools grow the conversation.
  return [...toolCalls, ...contextEvents(message.message.usage, message.message.model)];
}

function normalizeUser(message: UserStreamMessage): RockyEvent[] {
  return asBlocks(message.message.content)
    .filter((b) => b.type === 'tool_result')
    .map((b) => ({
      type: 'tool_result' as const,
      id: String(b.tool_use_id),
      output: b.content,
      isError: b.is_error === true,
    }));
}

function normalizeResult(message: ResultMessage): RockyEvent[] {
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

function normalizeSystem(message: SystemInitMessage | SystemOtherMessage): RockyEvent[] {
  switch (message.subtype) {
    case 'init': {
      const init = message as SystemInitMessage;
      return [
        {
          type: 'session_init',
          sessionId: init.session_id,
          model: init.model,
          cwd: init.cwd,
          tools: init.tools,
          slashCommands: init.slash_commands,
          agents: init.agents,
          skills: init.skills,
          mcpServers: init.mcp_servers,
          account: { apiKeySource: init.apiKeySource },
        },
      ];
    }

    case 'compact_boundary':
      return [
        {
          type: 'compact_boundary',
          reason: (message as SystemOtherMessage).compact_metadata?.trigger,
        },
      ];

    case 'commands_changed':
      return [
        {
          type: 'commands_changed',
          slashCommands: ((message as SystemOtherMessage).commands ?? []).map((c) =>
            typeof c === 'string' ? c : String(c.name ?? '')
          ),
        },
      ];

    case 'task_started':
      return [
        {
          type: 'subagent',
          phase: 'started',
          agentId: String((message as SystemOtherMessage).task_id ?? ''),
        },
      ];

    case 'task_updated':
      return [
        {
          type: 'subagent',
          phase: 'update',
          agentId: String((message as SystemOtherMessage).task_id ?? ''),
        },
      ];

    case 'task_notification':
      return [
        {
          type: 'subagent',
          phase: 'completed',
          agentId: String((message as SystemOtherMessage).task_id ?? ''),
          detail: (message as SystemOtherMessage).summary,
        },
      ];

    default:
      return [{ type: 'raw', provider: 'claude-cli', data: message }];
  }
}

function normalizeStreamEvent(message: StreamEventMessage): RockyEvent[] {
  const event = message.event;
  if (event.type !== 'content_block_delta' || !event.delta) return [];
  if (event.delta.type === 'text_delta' && event.delta.text) {
    return [{ type: 'text_delta', text: event.delta.text }];
  }
  if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
    return [{ type: 'thinking_delta', text: event.delta.thinking }];
  }
  return [];
}

/**
 * Stateful stream decoder for the live session.
 *
 * `normalizeClaudeMessage` is pure and stateless — correct for text/thinking
 * deltas, which are self-contained. But a tool call's input streams as
 * `input_json_delta` chunks that carry ONLY a block index, not the tool id. To
 * emit {@link ToolInputDeltaEvent}s tagged with the right id we must remember the
 * id announced by the preceding `content_block_start`. Anthropic streams content
 * blocks sequentially (one open at a time), so a single "current block" pointer
 * is sufficient and simplest.
 *
 * One decoder instance per {@link ClaudeCliSession}. Every non-`stream_event`
 * message delegates to the pure {@link normalizeClaudeMessage} unchanged — the
 * assembled `assistant` message still emits the authoritative complete
 * `tool_call`. These streamed events are best-effort live preview only.
 */
export class ClaudeStreamDecoder {
  /** The tool_use block currently streaming its input, or null. */
  private current: { id: string; name: string } | null = null;

  normalize(message: StreamMessage): RockyEvent[] {
    if (message.type === 'stream_event')
      return this.decodeStreamEvent(message as StreamEventMessage);
    return normalizeClaudeMessage(message);
  }

  private decodeStreamEvent(message: StreamEventMessage): RockyEvent[] {
    const event = message.event;
    switch (event.type) {
      case 'content_block_start': {
        const block = event.content_block;
        // A new block opens: any previously-tracked tool block is done. Only a
        // tool_use block is tracked (and announced); text/thinking clear it.
        if (
          block?.type === 'tool_use' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string'
        ) {
          this.current = { id: block.id, name: block.name };
          const parent = message.parent_tool_use_id ?? undefined;
          return [
            {
              type: 'tool_call_start',
              id: block.id,
              name: block.name,
              ...(parent ? { parentToolUseId: parent } : {}),
            },
          ];
        }
        this.current = null;
        return [];
      }
      case 'content_block_delta': {
        const delta = event.delta;
        if (!delta) return [];
        if (delta.type === 'text_delta' && delta.text)
          return [{ type: 'text_delta', text: delta.text }];
        if (delta.type === 'thinking_delta' && delta.thinking) {
          return [{ type: 'thinking_delta', text: delta.thinking }];
        }
        // Tool input chunk. The first chunk is often "" (skip — nothing to add).
        if (delta.type === 'input_json_delta' && delta.partial_json && this.current) {
          return [{ type: 'tool_input_delta', id: this.current.id, delta: delta.partial_json }];
        }
        return [];
      }
      case 'content_block_stop':
        this.current = null;
        return [];
      default:
        // message_start / message_delta / message_stop / unknown — no-op.
        return [];
    }
  }
}
