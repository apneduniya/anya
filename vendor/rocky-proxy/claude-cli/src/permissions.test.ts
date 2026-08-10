import { describe, expect, it } from 'vitest';
import type { PermissionRequest } from '@rocky-proxy/core';
import { buildCanUseTool } from './permissions.js';
import type { CanUseToolRequest } from './protocol.js';

const baseReq: CanUseToolRequest = {
  subtype: 'can_use_tool',
  tool_name: 'Bash',
  input: { command: 'ls -la' },
  tool_use_id: 'tu-7',
};

const signal = new AbortController().signal;

describe('buildCanUseTool', () => {
  it('classifies a Bash request and echoes input on allow', async () => {
    let seen: PermissionRequest | undefined;
    const handler = buildCanUseTool((req) => {
      seen = req;
      return { behavior: 'allow', scope: 'once' };
    });
    const result = (await handler(baseReq, signal)) as Record<string, unknown>;

    expect(seen).toMatchObject({ id: 'tu-7', kind: 'command', command: 'ls -la', toolName: 'Bash' });
    expect(result).toEqual({ behavior: 'allow', updatedInput: { command: 'ls -la' }, toolUseID: 'tu-7' });
  });

  it('returns updatedPermissions from suggestions on always-allow', async () => {
    const suggestions = [{ toolName: 'Bash', ruleContent: 'git *', behavior: 'allow' as const }];
    const handler = buildCanUseTool(() => ({ behavior: 'allow', scope: 'always' }));
    const result = (await handler({ ...baseReq, permission_suggestions: suggestions }, signal)) as Record<string, unknown>;
    expect(result.updatedPermissions).toEqual(suggestions);
  });

  it('maps a deny decision with a message', async () => {
    const handler = buildCanUseTool(() => ({ behavior: 'deny', message: 'nope', interrupt: true }));
    const result = (await handler(baseReq, signal)) as Record<string, unknown>;
    expect(result).toEqual({ behavior: 'deny', message: 'nope', interrupt: true, toolUseID: 'tu-7' });
  });

  it('classifies a file-edit tool by path', async () => {
    let seen: PermissionRequest | undefined;
    const handler = buildCanUseTool((req) => {
      seen = req;
      return { behavior: 'allow' };
    });
    await handler(
      { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/a.txt', content: 'x' }, tool_use_id: 'w1' },
      signal,
    );
    expect(seen).toMatchObject({ kind: 'file_change', paths: ['/a.txt'] });
  });
});
