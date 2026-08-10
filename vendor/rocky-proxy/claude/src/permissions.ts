import type { PermissionHandler, PermissionRequest } from '@rocky-proxy/core';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';

const FILE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

type ToolInput = Record<string, unknown>;
type CanUseToolOptions = Parameters<CanUseTool>[2];

function classify(toolName: string, input: ToolInput): Pick<PermissionRequest, 'kind' | 'command' | 'paths' | 'questions'> {
  if (toolName === 'Bash') {
    return { kind: 'command', command: typeof input.command === 'string' ? input.command : undefined };
  }
  if (FILE_EDIT_TOOLS.has(toolName)) {
    const path = input.file_path ?? input.notebook_path;
    return { kind: 'file_change', paths: typeof path === 'string' ? [path] : undefined };
  }
  if (toolName === 'AskUserQuestion') {
    const questions = Array.isArray(input.questions)
      ? (input.questions as PermissionRequest['questions'])
      : undefined;
    return { kind: 'user_input', questions };
  }
  return { kind: 'tool' };
}

function toRequest(toolName: string, input: ToolInput, options: CanUseToolOptions): PermissionRequest {
  return {
    id: options.toolUseID,
    toolName,
    input,
    title: options.title,
    displayName: options.displayName,
    description: options.description,
    agentId: options.agentID,
    ...classify(toolName, input),
  };
}

/**
 * Build a Claude `canUseTool` callback that delegates every approval to a
 * provider-agnostic {@link PermissionHandler}.
 *
 * For an "always allow" decision we echo back the SDK's own `suggestions` as
 * `updatedPermissions`, which is how the SDK persists a durable allow rule.
 */
export function buildCanUseTool(handler: PermissionHandler): CanUseTool {
  return async (toolName, input, options): Promise<PermissionResult> => {
    const decision = await handler(toRequest(toolName, input, options));

    if (decision.behavior === 'deny') {
      return {
        behavior: 'deny',
        message: decision.message ?? 'Denied by permission handler.',
        ...(decision.interrupt !== undefined ? { interrupt: decision.interrupt } : {}),
      };
    }

    // Claude Code's runtime schema requires `updatedInput` on an allow result;
    // echo the original input when the handler didn't rewrite it.
    const result: Extract<PermissionResult, { behavior: 'allow' }> = {
      behavior: 'allow',
      updatedInput: decision.updatedInput ?? input,
    };
    if (decision.scope === 'always' && options.suggestions) {
      result.updatedPermissions = options.suggestions;
    }
    return result;
  };
}
