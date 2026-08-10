import { denyAll } from '@rocky-proxy/core';
import { describe, expect, it, vi } from 'vitest';
import { CodexSession, isNoRolloutError } from './session.js';

/**
 * A minimal fake CodexRpcClient. `CodexSession`'s constructor is private and
 * takes `(client, handler)`; we construct via a cast and seed the thread/turn
 * ids a live session would hold, so the send/steer paths are exercised without a
 * real `codex app-server`.
 */
function makeSession(clientOverrides: Record<string, unknown> = {}) {
  const client = {
    call: vi.fn(),
    request: vi.fn().mockResolvedValue({ turnId: 't-new' }),
    notify: vi.fn(),
    onNotification: vi.fn(),
    onServerRequest: vi.fn(),
    close: vi.fn(),
    ...clientOverrides,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const session = new (CodexSession as any)(client, denyAll);
  session.threadId = 'thread-1';
  session.currentTurnId = 'turn-1';
  return { session, client };
}

describe('CodexSession.steer', () => {
  it('injects into the running turn via turn/steer when a turn is active', async () => {
    const { session, client } = makeSession({
      call: vi.fn().mockResolvedValue({ turnId: 'turn-1' }),
    });

    await session.steer({ text: 'also do X' });

    expect(client.call).toHaveBeenCalledWith('turn/steer', {
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'also do X', text_elements: [] }],
      expectedTurnId: 'turn-1',
    });
    // No fresh turn — steering appends to the in-flight one.
    expect(client.request).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });

  it('falls back to send() when turn/steer rejects (turn finished / not steerable)', async () => {
    const { session, client } = makeSession({
      call: vi.fn().mockRejectedValue(new Error('activeTurnNotSteerable')),
    });

    await session.steer({ text: 'late steer' });

    // The message is NOT lost — it starts a fresh turn.
    expect(client.request).toHaveBeenCalledWith(
      'turn/start',
      expect.objectContaining({
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'late steer', text_elements: [] }],
      })
    );
  });

  it('degrades to send() when no turn is active', async () => {
    const { session, client } = makeSession();
    session.currentTurnId = undefined;

    await session.steer({ text: 'no active turn' });

    expect(client.call).not.toHaveBeenCalled();
    expect(client.request).toHaveBeenCalledWith('turn/start', expect.anything());
  });
});

/**
 * Guards the native-fork regression: a memoryless fork happened because the fork
 * path never actually forked+resumed the source thread. These assert init's
 * thread-resolution so that can't silently regress.
 */
describe('CodexSession.init thread resolution', () => {
  function makeInitClient(overrides: Record<string, unknown> = {}) {
    return {
      request: vi.fn(async (method: string) => {
        if (method === 'thread/resume')
          return { thread: { id: 'forked-thread' }, model: 'm', cwd: '/c' };
        if (method === 'thread/start')
          return { thread: { id: 'fresh-thread' }, model: 'm', cwd: '/c' };
        return {};
      }),
      call: vi.fn(async (method: string) => {
        if (method === 'thread/fork') return { thread: { id: 'forked-thread' } };
        return {};
      }),
      notify: vi.fn(),
      onNotification: vi.fn(),
      onServerRequest: vi.fn(),
      close: vi.fn(),
      ...overrides,
    };
  }
  const build = (client: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    new (CodexSession as any)(client, denyAll);

  it('forkFrom: forks the source thread, then RESUMES the fork (never thread/start)', async () => {
    const client = makeInitClient();
    const session = build(client);
    await session.init({ forkFrom: 'source-thread', cwd: '/c' });

    expect(client.call).toHaveBeenCalledWith('thread/fork', { threadId: 'source-thread' });
    expect(client.request).toHaveBeenCalledWith('thread/resume', { threadId: 'forked-thread' });
    expect(client.request).not.toHaveBeenCalledWith('thread/start', expect.anything());
    expect(session.id).toBe('forked-thread');
  });

  it('resume (no forkFrom): resumes the given thread, no fork', async () => {
    const client = makeInitClient();
    const session = build(client);
    await session.init({ resume: 'existing-thread', cwd: '/c' });

    expect(client.call).not.toHaveBeenCalledWith('thread/fork', expect.anything());
    expect(client.request).toHaveBeenCalledWith('thread/resume', { threadId: 'existing-thread' });
  });

  it('neither: starts a fresh thread', async () => {
    const client = makeInitClient();
    const session = build(client);
    await session.init({ cwd: '/c' });

    expect(client.call).not.toHaveBeenCalledWith('thread/fork', expect.anything());
    expect(client.request).not.toHaveBeenCalledWith('thread/resume', expect.anything());
    expect(client.request).toHaveBeenCalledWith('thread/start', expect.anything());
    expect(session.id).toBe('fresh-thread');
  });

  it('falls back to a fresh thread when resume fails with "no rollout found"', async () => {
    const client = makeInitClient({
      request: vi.fn(async (method: string) => {
        if (method === 'thread/resume') {
          throw new Error('TransportError: no rollout found for thread id abc-123');
        }
        if (method === 'thread/start')
          return { thread: { id: 'fresh-thread' }, model: 'm', cwd: '/c' };
        return {};
      }),
    });
    const session = build(client);
    await session.init({ resume: 'rollout-less-thread', cwd: '/c' });

    expect(client.request).toHaveBeenCalledWith('thread/resume', expect.anything());
    expect(client.request).toHaveBeenCalledWith('thread/start', expect.anything());
    expect(session.id).toBe('fresh-thread'); // recovered onto a usable thread
  });

  it('re-throws non-rollout resume errors (no silent fresh start)', async () => {
    const client = makeInitClient({
      request: vi.fn(async (method: string) => {
        if (method === 'thread/resume') throw new Error('some other transport failure');
        return { thread: { id: 'fresh-thread' }, model: 'm', cwd: '/c' };
      }),
    });
    const session = build(client);
    await expect(session.init({ resume: 'thread', cwd: '/c' })).rejects.toThrow(
      'some other transport failure'
    );
  });
});

describe('isNoRolloutError', () => {
  it('matches the app-server "no rollout found" message', () => {
    expect(isNoRolloutError(new Error('TransportError: no rollout found for thread id x'))).toBe(
      true
    );
    expect(isNoRolloutError('no rollout found')).toBe(true);
  });
  it('does not match unrelated errors', () => {
    expect(isNoRolloutError(new Error('connection refused'))).toBe(false);
    expect(isNoRolloutError(undefined)).toBe(false);
  });
});
