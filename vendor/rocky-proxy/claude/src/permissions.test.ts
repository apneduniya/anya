import { describe, expect, it } from 'vitest';
import type { PermissionHandler, PermissionRequest } from '@rocky-proxy/core';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { buildCanUseTool } from './permissions.js';

type Opts = Parameters<CanUseTool>[2];
const opts = (over: Partial<Opts> = {}): Opts =>
  ({ toolUseID: 'tu-1', signal: new AbortController().signal, ...over }) as Opts;

describe('buildCanUseTool', () => {
  it('classifies Bash as a command request', async () => {
    let seen: PermissionRequest | undefined;
    const handler: PermissionHandler = (req) => {
      seen = req;
      return { behavior: 'allow' };
    };
    await buildCanUseTool(handler)('Bash', { command: 'ls -la' }, opts());
    expect(seen).toMatchObject({ kind: 'command', command: 'ls -la', toolName: 'Bash', id: 'tu-1' });
  });

  it('classifies Edit as a file_change request', async () => {
    let seen: PermissionRequest | undefined;
    await buildCanUseTool((req) => {
      seen = req;
      return { behavior: 'allow' };
    })('Edit', { file_path: '/x.ts' }, opts());
    expect(seen).toMatchObject({ kind: 'file_change', paths: ['/x.ts'] });
  });

  it('passes updatedInput through on allow', async () => {
    const result = await buildCanUseTool(() => ({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
    }))('Bash', { command: 'rm -rf /' }, opts());
    expect(result).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
  });

  it('echoes the original input on a plain allow', async () => {
    const result = await buildCanUseTool(() => ({ behavior: 'allow' }))(
      'Read',
      { file_path: '/x.ts' },
      opts(),
    );
    expect(result).toEqual({ behavior: 'allow', updatedInput: { file_path: '/x.ts' } });
  });

  it('echoes suggestions as updatedPermissions for an always-allow', async () => {
    const suggestions = [{ type: 'addRules', rules: [], behavior: 'allow', destination: 'session' }];
    const result = await buildCanUseTool(() => ({ behavior: 'allow', scope: 'always' }))(
      'Read',
      {},
      opts({ suggestions: suggestions as Opts['suggestions'] }),
    );
    expect(result).toEqual({ behavior: 'allow', updatedInput: {}, updatedPermissions: suggestions });
  });

  it('maps deny with message and interrupt', async () => {
    const result = await buildCanUseTool(() => ({
      behavior: 'deny',
      message: 'nope',
      interrupt: true,
    }))('Bash', { command: 'x' }, opts());
    expect(result).toEqual({ behavior: 'deny', message: 'nope', interrupt: true });
  });
});
