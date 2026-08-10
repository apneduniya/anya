import { isTransientRockyEvent } from '@rocky-proxy/core';
import { describe, expect, it } from 'vitest';
import { ClaudeStreamDecoder } from './normalize.js';
import type { StreamMessage } from './protocol.js';

// Structurally-faithful stream_event fixtures matching `claude` 2.1.x wire shapes
// (verified against a live capture): content_block_start carries the tool_use
// id+name; input_json_delta carries partial_json; parent_tool_use_id is top-level.
const asMsg = (m: unknown) => m as StreamMessage;

const start = (id: string, name: string, parent: string | null = null) =>
  asMsg({
    type: 'stream_event',
    parent_tool_use_id: parent,
    event: {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id, name, input: {} },
    },
  });
const inputDelta = (partial_json: string) =>
  asMsg({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json },
    },
  });
const stop = () => asMsg({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });

describe('ClaudeStreamDecoder', () => {
  it('emits tool_call_start then tool_input_delta for a streaming tool input', () => {
    const d = new ClaudeStreamDecoder();
    expect(d.normalize(start('t1', 'Write'))).toEqual([
      { type: 'tool_call_start', id: 't1', name: 'Write' },
    ]);
    expect(d.normalize(inputDelta('{"file_path":'))).toEqual([
      { type: 'tool_input_delta', id: 't1', delta: '{"file_path":' },
    ]);
    expect(d.normalize(inputDelta('"/a.html"}'))).toEqual([
      { type: 'tool_input_delta', id: 't1', delta: '"/a.html"}' },
    ]);
    expect(d.normalize(stop())).toEqual([]);
  });

  it('carries parent_tool_use_id (subagent tool calls)', () => {
    const d = new ClaudeStreamDecoder();
    expect(d.normalize(start('t2', 'Write', 'parent-1'))).toEqual([
      { type: 'tool_call_start', id: 't2', name: 'Write', parentToolUseId: 'parent-1' },
    ]);
  });

  it('skips the empty first partial_json chunk', () => {
    const d = new ClaudeStreamDecoder();
    d.normalize(start('t1', 'Write'));
    expect(d.normalize(inputDelta(''))).toEqual([]);
  });

  it('drops an input delta with no open tool block (stop already cleared it)', () => {
    const d = new ClaudeStreamDecoder();
    d.normalize(start('t1', 'Write'));
    d.normalize(stop());
    expect(d.normalize(inputDelta('{"x":1}'))).toEqual([]);
  });

  it('still streams text and thinking deltas, and ignores signature deltas', () => {
    const d = new ClaudeStreamDecoder();
    expect(
      d.normalize(
        asMsg({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
        })
      )
    ).toEqual([{ type: 'text_delta', text: 'hi' }]);
    expect(
      d.normalize(
        asMsg({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'hmm' },
          },
        })
      )
    ).toEqual([{ type: 'thinking_delta', text: 'hmm' }]);
    expect(
      d.normalize(
        asMsg({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'signature_delta', signature: 'sig' },
          },
        })
      )
    ).toEqual([]);
  });

  it('a text block opening clears any tracked tool block', () => {
    const d = new ClaudeStreamDecoder();
    d.normalize(start('t1', 'Write'));
    // A new (non-tool) block starts — the tool pointer must clear.
    expect(
      d.normalize(
        asMsg({
          type: 'stream_event',
          event: { type: 'content_block_start', index: 2, content_block: { type: 'text' } },
        })
      )
    ).toEqual([]);
    expect(d.normalize(inputDelta('{"x":1}'))).toEqual([]); // no open tool → dropped
  });

  it('delegates non-stream_event messages to the pure normalizer (assistant tool_call)', () => {
    const d = new ClaudeStreamDecoder();
    const events = d.normalize(
      asMsg({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Write',
              input: { file_path: '/a.html', content: '<x>' },
            },
          ],
        },
      })
    );
    expect(events).toContainEqual({
      type: 'tool_call',
      id: 't1',
      name: 'Write',
      input: { file_path: '/a.html', content: '<x>' },
    });
  });

  it('the two new event types are transient (never persisted/buffered)', () => {
    expect(isTransientRockyEvent({ type: 'tool_call_start', id: 't', name: 'Write' })).toBe(true);
    expect(isTransientRockyEvent({ type: 'tool_input_delta', id: 't', delta: 'x' })).toBe(true);
    expect(isTransientRockyEvent({ type: 'tool_call', id: 't', name: 'Write', input: {} })).toBe(
      false
    );
    expect(isTransientRockyEvent({ type: 'text_delta', text: 'x' })).toBe(false);
  });
});
