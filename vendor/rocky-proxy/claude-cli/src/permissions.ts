import type { PermissionHandler, PermissionRequest } from '@rocky-proxy/core';
import type { CanUseToolHandler } from './transport.js';
import type { CanUseToolRequest } from './protocol.js';

const FILE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

type ToolInput = Record<string, unknown>;

function classify(
  toolName: string,
  input: ToolInput,
): Pick<PermissionRequest, 'kind' | 'command' | 'paths' | 'questions'> {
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

function toRequest(req: CanUseToolRequest): PermissionRequest {
  return {
    id: req.tool_use_id ?? req.tool_name,
    toolName: req.tool_name,
    input: req.input,
    title: req.title,
    displayName: req.display_name,
    description: req.description,
    agentId: req.agent_id,
    suggestions: req.permission_suggestions as PermissionRequest['suggestions'],
    ...classify(req.tool_name, req.input),
  };
}

/**
 * Build the transport's `can_use_tool` handler from a provider-agnostic
 * {@link PermissionHandler}.
 *
 * The resolved object is sent back over the control channel verbatim. The CLI
 * requires `updatedInput` on an allow decision — we echo the original input when
 * the handler didn't rewrite it. `toolUseID` is echoed back to correlate. For an
 * "always allow" decision we return the CLI's own `permission_suggestions` as
 * `updatedPermissions`, which is how a durable allow rule is persisted.
 */
export function buildCanUseTool(handler: PermissionHandler): CanUseToolHandler {
  return async (req) => {
    const decision = await handler(toRequest(req));
    const toolUseID = req.tool_use_id;

    if (decision.behavior === 'deny') {
      return {
        behavior: 'deny',
        message: decision.message ?? 'Denied by permission handler.',
        ...(decision.interrupt !== undefined ? { interrupt: decision.interrupt } : {}),
        ...(toolUseID ? { toolUseID } : {}),
      };
    }

    return {
      behavior: 'allow',
      updatedInput: decision.updatedInput ?? req.input,
      ...(decision.scope === 'always' && req.permission_suggestions
        ? { updatedPermissions: req.permission_suggestions }
        : {}),
      ...(toolUseID ? { toolUseID } : {}),
    };
  };
}
