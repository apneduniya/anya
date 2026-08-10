import type { PlanEntry, RockyEvent } from './events.js';

/** A tool invocation as seen on the wire, before provider-specific mapping. */
export interface RawToolUse {
  id: string;
  name: string;
  input: unknown;
  parentToolUseId?: string;
}

type TodoStatus = PlanEntry['status'];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

/** Map a Claude `TodoWrite` input (`{ todos: [{content, status}] }`) to entries. */
function todoEntries(input: unknown): PlanEntry[] | undefined {
  const todos = asRecord(input)?.todos;
  if (!Array.isArray(todos)) return undefined;
  return todos
    .map((t): PlanEntry | null => {
      const rec = asRecord(t);
      const content = rec?.content;
      if (typeof content !== 'string') return null;
      const status = rec?.status;
      const valid: TodoStatus[] = ['pending', 'in_progress', 'completed'];
      return {
        content,
        status: valid.includes(status as TodoStatus) ? (status as TodoStatus) : undefined,
      };
    })
    .filter((e): e is PlanEntry => e !== null);
}

/** Split a markdown plan (Claude `ExitPlanMode` input) into readable entries. */
function planEntries(plan: string): PlanEntry[] {
  const lines = plan
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
  return (lines.length ? lines : [plan.trim()]).map((content) => ({ content }));
}

/**
 * Convert a tool-use block into the most specific {@link RockyEvent}: Claude's
 * `TodoWrite` becomes a `todo`, `ExitPlanMode` becomes a `plan`, and everything
 * else a generic `tool_call`. Lets the UI render checklists/plans uniformly
 * across providers (Codex already emits these natively).
 */
export function toolUseToEvent(tool: RawToolUse): RockyEvent {
  if (tool.name === 'TodoWrite') {
    const items = todoEntries(tool.input);
    if (items) return { type: 'todo', items };
  }
  if (tool.name === 'ExitPlanMode') {
    const plan = asRecord(tool.input)?.plan;
    if (typeof plan === 'string') return { type: 'plan', entries: planEntries(plan) };
  }
  return {
    type: 'tool_call',
    id: tool.id,
    name: tool.name,
    input: tool.input,
    parentToolUseId: tool.parentToolUseId,
  };
}
