import { describe, expect, it } from 'vitest';
import { normalizeCodexNotification } from './normalize.js';
import type { NotifParamsFor } from './protocol/methods.js';

describe('normalizeCodexNotification', () => {
  it('maps agentMessage delta to text_delta', () => {
    expect(
      normalizeCodexNotification('item/agentMessage/delta', {
        threadId: 't',
        turnId: 'r',
        itemId: 'i',
        delta: 'hi',
      })
    ).toEqual([{ type: 'text_delta', text: 'hi' }]);
  });

  it('maps reasoning textDelta to thinking_delta', () => {
    expect(normalizeCodexNotification('item/reasoning/textDelta', { delta: 'pondering' })).toEqual([
      { type: 'thinking_delta', text: 'pondering' },
    ]);
  });

  it('maps a started command execution to a tool_call', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: { type: 'commandExecution', id: 'c1', command: 'ls', status: 'running' },
      })
    ).toEqual([{ type: 'tool_call', id: 'c1', name: 'shell', input: { command: 'ls' } }]);
  });

  it('maps a completed command with non-zero exit to an error tool_result', () => {
    expect(
      normalizeCodexNotification('item/completed', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'commandExecution',
          id: 'c1',
          command: 'ls',
          status: 'failed',
          aggregatedOutput: 'boom',
          exitCode: 1,
        },
      })
    ).toEqual([{ type: 'tool_result', id: 'c1', output: 'boom', isError: true }]);
  });

  it('carries cwd and parsed command actions into a started shell tool_call', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'commandExecution',
          id: 'c2',
          command: 'cat src/foo.ts',
          cwd: '/repo',
          source: 'agent',
          status: 'running',
          commandActions: [
            { type: 'read', command: 'cat src/foo.ts', name: 'foo.ts', path: 'src/foo.ts' },
          ],
        },
      })
    ).toEqual([
      {
        type: 'tool_call',
        id: 'c2',
        name: 'shell',
        input: {
          command: 'cat src/foo.ts',
          cwd: '/repo',
          actions: ['Read foo.ts'],
          parsedActions: [{ type: 'read', path: 'src/foo.ts', name: 'foo.ts' }],
        },
      },
    ]);
  });

  it('maps listFiles/search command actions to structured parsedActions', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'commandExecution',
          id: 'c3',
          command: 'rg foo src',
          source: 'agent',
          status: 'running',
          commandActions: [
            { type: 'listFiles', command: 'ls src', path: 'src' },
            { type: 'search', command: 'rg foo src', query: 'foo', path: 'src' },
            { type: 'unknown', command: 'noop' },
          ],
        },
      })
    ).toEqual([
      {
        type: 'tool_call',
        id: 'c3',
        name: 'shell',
        input: {
          command: 'rg foo src',
          actions: ['List src', 'Search "foo" in src'],
          parsedActions: [
            { type: 'list', path: 'src' },
            { type: 'search', query: 'foo', path: 'src' },
          ],
        },
      },
    ]);
  });

  it('carries durationMs onto a completed command tool_result when reported', () => {
    expect(
      normalizeCodexNotification('item/completed', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'commandExecution',
          id: 'c2',
          command: 'ls',
          status: 'completed',
          aggregatedOutput: 'ok',
          exitCode: 0,
          durationMs: 1234,
        },
      })
    ).toEqual([{ type: 'tool_result', id: 'c2', output: 'ok', isError: false, durationMs: 1234 }]);
  });

  it('maps a started web search, taking the query from the action when query is empty', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'webSearch',
          id: 'w1',
          query: '',
          action: { type: 'search', query: 'recent science', queries: ['recent science'] },
        },
      })
    ).toEqual([
      { type: 'tool_call', id: 'w1', name: 'web_search', input: { query: 'recent science' } },
    ]);
  });

  it('maps a completed web search to the issued query and queries', () => {
    expect(
      normalizeCodexNotification('item/completed', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'webSearch',
          id: 'w1',
          query: 'recent science',
          action: { type: 'search', queries: ['recent science', 'odd discovery 2026'] },
        },
      })
    ).toEqual([
      {
        type: 'tool_result',
        id: 'w1',
        output: { query: 'recent science', queries: ['recent science', 'odd discovery 2026'] },
        isError: false,
      },
    ]);
  });

  it('maps a web search that opens a page to a web_fetch tool call (favicon card)', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'webSearch',
          id: 'w2',
          query: '',
          action: { type: 'openPage', url: 'https://openai.com/blog' },
        },
      })
    ).toEqual([
      { type: 'tool_call', id: 'w2', name: 'web_fetch', input: { url: 'https://openai.com/blog' } },
    ]);
  });

  it('maps a completed page-open web search to a url result', () => {
    expect(
      normalizeCodexNotification('item/completed', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'webSearch',
          id: 'w2',
          query: '',
          action: { type: 'openPage', url: 'https://openai.com/blog' },
        },
      })
    ).toEqual([
      { type: 'tool_result', id: 'w2', output: { url: 'https://openai.com/blog' }, isError: false },
    ]);
  });

  it('maps a started dynamic tool call to a namespaced tool_call', () => {
    expect(
      normalizeCodexNotification('item/started', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'dynamicToolCall',
          id: 'd1',
          namespace: 'custom',
          tool: 'lookup',
          arguments: { q: 'x' },
          status: 'running',
          contentItems: null,
          success: null,
        },
      })
    ).toEqual([{ type: 'tool_call', id: 'd1', name: 'custom__lookup', input: { q: 'x' } }]);
  });

  it('maps a completed dynamic tool call, flattening text output and reading success', () => {
    expect(
      normalizeCodexNotification('item/completed', {
        threadId: 't',
        turnId: 'r',
        item: {
          type: 'dynamicToolCall',
          id: 'd1',
          namespace: null,
          tool: 'lookup',
          arguments: {},
          status: 'failed',
          contentItems: [{ type: 'inputText', text: 'boom' }],
          success: false,
        },
      })
    ).toEqual([{ type: 'tool_result', id: 'd1', output: 'boom', isError: true }]);
  });

  it('maps token usage', () => {
    const events = normalizeCodexNotification('thread/tokenUsage/updated', {
      threadId: 't',
      turnId: 'r',
      tokenUsage: {
        total: {
          totalTokens: 30,
          inputTokens: 20,
          cachedInputTokens: 5,
          outputTokens: 10,
          reasoningOutputTokens: 2,
        },
        last: {
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 200000,
      },
    });
    expect(events).toEqual([
      {
        type: 'usage',
        usage: {
          inputTokens: 20,
          outputTokens: 10,
          cacheReadTokens: 5,
          reasoningTokens: 2,
          totalTokens: 30,
          contextWindow: 200000,
        },
      },
    ]);
  });

  it('emits a context event from the last request input over the reported window', () => {
    const events = normalizeCodexNotification('thread/tokenUsage/updated', {
      threadId: 't',
      turnId: 'r',
      tokenUsage: {
        total: {
          totalTokens: 300,
          inputTokens: 200,
          cachedInputTokens: 50,
          outputTokens: 100,
          reasoningOutputTokens: 0,
        },
        last: {
          totalTokens: 140,
          inputTokens: 136_000,
          cachedInputTokens: 100_000,
          outputTokens: 40,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 272_000,
      },
    });
    expect(events).toContainEqual({
      type: 'context',
      context: { usedTokens: 136_000, maxTokens: 272_000, usedPercent: 50 },
    });
  });

  it('maps a failed turn to an error result', () => {
    expect(
      normalizeCodexNotification('turn/completed', {
        threadId: 't',
        turn: { id: 'r', status: 'failed', durationMs: 12 },
      })
    ).toEqual([{ type: 'result', subtype: 'error', durationMs: 12, isError: true }]);
  });

  it('maps a completed turn to a success result', () => {
    expect(
      normalizeCodexNotification('turn/completed', {
        threadId: 't',
        turn: { id: 'r', status: 'completed', durationMs: 5 },
      })
    ).toEqual([{ type: 'result', subtype: 'success', durationMs: 5, isError: false }]);
  });

  it('maps a non-failed/non-completed terminal status to interrupted, not success', () => {
    expect(
      normalizeCodexNotification('turn/completed', {
        threadId: 't',
        turn: { id: 'r', status: 'interrupted', durationMs: 3 },
      })
    ).toEqual([{ type: 'result', subtype: 'interrupted', durationMs: 3, isError: false }]);
  });

  it('maps a terminal error to the real message + code, retryable:false (real wire shape)', () => {
    const params = {
      error: {
        message: 'context window exceeded',
        codexErrorInfo: 'contextWindowExceeded',
        additionalDetails: null,
      },
      willRetry: false,
      threadId: 't',
      turnId: 'r',
    } satisfies NotifParamsFor<'error'>;
    expect(normalizeCodexNotification('error', params)).toEqual([
      {
        type: 'error',
        message: 'context window exceeded',
        retryable: false,
        code: 'contextWindowExceeded',
      },
    ]);
  });

  it('marks an auto-retried transient error retryable:true and derives code from the object variant', () => {
    const params = {
      error: {
        message: 'connection lost',
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
        additionalDetails: null,
      },
      willRetry: true,
      threadId: 't',
      turnId: 'r',
    } satisfies NotifParamsFor<'error'>;
    expect(normalizeCodexNotification('error', params)).toEqual([
      { type: 'error', message: 'connection lost', retryable: true, code: 'httpConnectionFailed' },
    ]);
  });

  it('falls back to a safe message when the error carries none', () => {
    const params = {
      error: { message: '', codexErrorInfo: null, additionalDetails: null },
      willRetry: false,
      threadId: 't',
      turnId: 'r',
    } satisfies NotifParamsFor<'error'>;
    expect(normalizeCodexNotification('error', params)).toEqual([
      { type: 'error', message: 'Unknown Codex error', retryable: false },
    ]);
  });

  it('falls back to raw for unmapped notifications', () => {
    expect(normalizeCodexNotification('thread/name/updated', { x: 1 })).toEqual([
      { type: 'raw', provider: 'codex', data: { method: 'thread/name/updated', params: { x: 1 } } },
    ]);
  });

  it('carries a truly unknown method as raw', () => {
    expect(normalizeCodexNotification('some/future/method', { a: 1 })).toEqual([
      { type: 'raw', provider: 'codex', data: { method: 'some/future/method', params: { a: 1 } } },
    ]);
  });

  it('maps reasoning summary deltas to thinking (part boundary → paragraph break)', () => {
    expect(
      normalizeCodexNotification('item/reasoning/summaryTextDelta', {
        threadId: 't',
        turnId: 'r',
        itemId: 'i',
        delta: 'plan: ',
        summaryIndex: 0,
      })
    ).toEqual([{ type: 'thinking_delta', text: 'plan: ' }]);
    expect(
      normalizeCodexNotification('item/reasoning/summaryPartAdded', {
        threadId: 't',
        turnId: 'r',
        itemId: 'i',
        summaryIndex: 1,
      })
    ).toEqual([{ type: 'thinking_delta', text: '\n\n' }]);
  });

  it('maps turn/plan/updated to a todo, normalizing inProgress → in_progress', () => {
    expect(
      normalizeCodexNotification('turn/plan/updated', {
        threadId: 't',
        turnId: 'r',
        explanation: null,
        plan: [
          { step: 'read files', status: 'completed' },
          { step: 'write code', status: 'inProgress' },
          { step: 'test', status: 'pending' },
        ],
      })
    ).toEqual([
      {
        type: 'todo',
        turnId: 'r',
        items: [
          { content: 'read files', status: 'completed' },
          { content: 'write code', status: 'in_progress' },
          { content: 'test', status: 'pending' },
        ],
      },
    ]);
  });

  it('re-emits a tool_call with the item id for a live apply_patch diff', () => {
    const changes = [{ path: 'a.ts', kind: 'update', diff: '@@ -1 +1 @@' }];
    expect(
      normalizeCodexNotification('item/fileChange/patchUpdated', {
        threadId: 't',
        turnId: 'r',
        itemId: 'fc-1',
        changes,
      })
    ).toEqual([{ type: 'tool_call', id: 'fc-1', name: 'apply_patch', input: { changes } }]);
  });

  it('maps commandExecution outputDelta to a tool_output_delta by item id', () => {
    expect(
      normalizeCodexNotification('item/commandExecution/outputDelta', {
        threadId: 't',
        turnId: 'r',
        itemId: 'cmd-1',
        delta: 'line of output\n',
      })
    ).toEqual([{ type: 'tool_output_delta', id: 'cmd-1', delta: 'line of output\n' }]);
  });

  it('maps turn/diff/updated to a turn_diff carrying the turnId', () => {
    expect(
      normalizeCodexNotification('turn/diff/updated', {
        threadId: 't',
        turnId: 'r',
        diff: '@@ -1 +1 @@',
      })
    ).toEqual([{ type: 'turn_diff', turnId: 'r', diff: '@@ -1 +1 @@' }]);
  });

  it('maps the warning family to warning events with the right kind', () => {
    expect(normalizeCodexNotification('warning', { threadId: null, message: 'heads up' })).toEqual([
      { type: 'warning', message: 'heads up', kind: 'general' },
    ]);
    expect(
      normalizeCodexNotification('guardianWarning', { threadId: 't', message: 'blocked' })
    ).toEqual([{ type: 'warning', message: 'blocked', kind: 'guardian' }]);
    expect(
      normalizeCodexNotification('deprecationNotice', { summary: 'old api', details: 'use new' })
    ).toEqual([{ type: 'warning', message: 'old api\n\nuse new', kind: 'deprecation' }]);
    expect(
      normalizeCodexNotification('model/rerouted', {
        threadId: 't',
        turnId: 'r',
        fromModel: 'a',
        toModel: 'b',
        reason: 'auto',
      })
    ).toEqual([{ type: 'warning', message: 'Model switched from a to b.', kind: 'general' }]);
  });
});
