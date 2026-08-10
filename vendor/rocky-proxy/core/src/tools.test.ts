import { describe, expect, it } from 'vitest';
import { toolUseToEvent } from './tools.js';

describe('toolUseToEvent', () => {
  it('maps a generic tool to a tool_call', () => {
    expect(
      toolUseToEvent({ id: 't1', name: 'Read', input: { file_path: '/a' }, parentToolUseId: 'p1' })
    ).toEqual({
      type: 'tool_call',
      id: 't1',
      name: 'Read',
      input: { file_path: '/a' },
      parentToolUseId: 'p1',
    });
  });

  it('maps TodoWrite to a todo event with statuses', () => {
    expect(
      toolUseToEvent({
        id: 't2',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'first', status: 'completed', activeForm: 'doing first' },
            { content: 'second', status: 'in_progress' },
            { content: 'third', status: 'bogus' },
          ],
        },
      })
    ).toEqual({
      type: 'todo',
      items: [
        { content: 'first', status: 'completed' },
        { content: 'second', status: 'in_progress' },
        { content: 'third', status: undefined },
      ],
    });
  });

  it('maps ExitPlanMode to a plan event, splitting markdown list items', () => {
    expect(
      toolUseToEvent({
        id: 't3',
        name: 'ExitPlanMode',
        input: { plan: '- step one\n- step two\n1. step three' },
      })
    ).toEqual({
      type: 'plan',
      entries: [{ content: 'step one' }, { content: 'step two' }, { content: 'step three' }],
    });
  });

  it('falls back to tool_call when the special input is malformed', () => {
    expect(toolUseToEvent({ id: 't4', name: 'TodoWrite', input: { todos: 'nope' } })).toMatchObject(
      {
        type: 'tool_call',
        name: 'TodoWrite',
      }
    );
    expect(toolUseToEvent({ id: 't5', name: 'ExitPlanMode', input: {} })).toMatchObject({
      type: 'tool_call',
      name: 'ExitPlanMode',
    });
  });
});
