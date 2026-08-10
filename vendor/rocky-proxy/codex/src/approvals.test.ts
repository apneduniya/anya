import type { PermissionHandler } from '@rocky-proxy/core';
import { describe, expect, it } from 'vitest';
import { handleCodexServerRequest } from './approvals.js';

const cmdParams = {
  threadId: 't',
  turnId: 'r',
  itemId: 'i',
  command: 'rm -rf /',
  reason: 'cleanup',
};

describe('handleCodexServerRequest', () => {
  it('maps allow-once to accept for a command approval', async () => {
    const handler: PermissionHandler = () => ({ behavior: 'allow' });
    expect(
      await handleCodexServerRequest('item/commandExecution/requestApproval', cmdParams, handler)
    ).toEqual({
      decision: 'accept',
    });
  });

  it('maps allow-always to acceptForSession', async () => {
    const handler: PermissionHandler = () => ({ behavior: 'allow', scope: 'always' });
    expect(
      await handleCodexServerRequest('item/commandExecution/requestApproval', cmdParams, handler)
    ).toEqual({
      decision: 'acceptForSession',
    });
  });

  it('maps deny to decline and deny+interrupt to cancel', async () => {
    expect(
      await handleCodexServerRequest('item/commandExecution/requestApproval', cmdParams, () => ({
        behavior: 'deny',
      }))
    ).toEqual({ decision: 'decline' });
    expect(
      await handleCodexServerRequest('item/commandExecution/requestApproval', cmdParams, () => ({
        behavior: 'deny',
        interrupt: true,
      }))
    ).toEqual({ decision: 'cancel' });
  });

  it('passes a command request to the handler with the right shape', async () => {
    let captured;
    await handleCodexServerRequest('item/commandExecution/requestApproval', cmdParams, (req) => {
      captured = req;
      return { behavior: 'allow' };
    });
    expect(captured).toMatchObject({
      kind: 'command',
      command: 'rm -rf /',
      toolName: 'shell',
      id: 'i',
    });
  });

  it('returns answers for a user-input request', async () => {
    const handler: PermissionHandler = () => ({
      behavior: 'allow',
      updatedInput: { answers: { q1: { text: 'yes' } } },
    });
    const params = {
      threadId: 't',
      turnId: 'r',
      itemId: 'i',
      questions: [{ question: 'ok?', options: [{ label: 'yes' }] }],
    };
    expect(await handleCodexServerRequest('item/tool/requestUserInput', params, handler)).toEqual({
      answers: { q1: { text: 'yes' } },
    });
  });

  it('grants the requested profile on allow for item/permissions/requestApproval', async () => {
    const params = {
      threadId: 't',
      turnId: 'r',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/repo',
      reason: 'needs network',
      permissions: { network: { allowAll: true }, fileSystem: null },
    };
    expect(
      await handleCodexServerRequest('item/permissions/requestApproval', params, () => ({
        behavior: 'allow',
        scope: 'always',
      }))
    ).toEqual({
      permissions: { network: { allowAll: true }, fileSystem: undefined },
      scope: 'session',
    });
  });

  it('marks the escalation request so the policy layer always prompts (never auto-approves)', async () => {
    const params = {
      threadId: 't',
      turnId: 'r',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/repo',
      reason: 'needs network',
      permissions: { network: { allowAll: true }, fileSystem: null },
    };
    let seen: { escalation?: boolean } | undefined;
    await handleCodexServerRequest('item/permissions/requestApproval', params, (req) => {
      seen = req;
      return { behavior: 'deny' };
    });
    expect(seen?.escalation).toBe(true);
  });

  it('defaults an allowed grant to turn scope unless the user chose "always"', async () => {
    const params = {
      threadId: 't',
      turnId: 'r',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/repo',
      reason: 'needs fs',
      permissions: { network: null, fileSystem: { read: true, write: false } },
    };
    expect(
      await handleCodexServerRequest('item/permissions/requestApproval', params, () => ({
        behavior: 'allow',
        scope: 'once',
      }))
    ).toEqual({
      permissions: { network: undefined, fileSystem: { read: true, write: false } },
      scope: 'turn',
    });
  });

  it('grants nothing on deny for item/permissions/requestApproval', async () => {
    const params = {
      threadId: 't',
      turnId: 'r',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/repo',
      reason: null,
      permissions: { network: { allowAll: true }, fileSystem: null },
    };
    expect(
      await handleCodexServerRequest('item/permissions/requestApproval', params, () => ({
        behavior: 'deny',
      }))
    ).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('accepts an MCP elicitation with content, declines otherwise', async () => {
    const params = {
      threadId: 't',
      turnId: 'r',
      serverName: 'srv',
      mode: 'form',
      message: 'name?',
      requestedSchema: {},
      _meta: null,
    };
    expect(
      await handleCodexServerRequest('mcpServer/elicitation/request', params, () => ({
        behavior: 'allow',
        updatedInput: { content: { name: 'Ada' } },
      }))
    ).toEqual({ action: 'accept', content: { name: 'Ada' }, _meta: null });
    expect(
      await handleCodexServerRequest('mcpServer/elicitation/request', params, () => ({
        behavior: 'deny',
      }))
    ).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('replies with a structured failure for a client tool call (no registry)', async () => {
    const result = (await handleCodexServerRequest('item/tool/call', {}, () => ({
      behavior: 'allow',
    }))) as {
      success: boolean;
      contentItems: unknown[];
    };
    expect(result.success).toBe(false);
    expect(result.contentItems.length).toBeGreaterThan(0);
  });

  it('surfaces a clear error for attestation and chatgpt token refresh', async () => {
    await expect(
      handleCodexServerRequest('attestation/generate', {}, () => ({ behavior: 'allow' }))
    ).rejects.toThrow(/attestation token/);
    await expect(
      handleCodexServerRequest('account/chatgptAuthTokens/refresh', {}, () => ({
        behavior: 'allow',
      }))
    ).rejects.toThrow(/auth-token refresh/);
  });

  it('throws the exhaustive-default error for a truly unknown method', async () => {
    await expect(
      handleCodexServerRequest('some/unknown/method', {}, () => ({ behavior: 'allow' }))
    ).rejects.toThrow(/Unhandled Codex server request/);
  });
});
