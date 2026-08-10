import { describe, expect, it } from 'vitest';
import { CodexProvider } from './provider.js';

describe('CodexProvider capabilities', () => {
  const caps = new CodexProvider().capabilities();

  it('advertises image input (localImage/image UserInput items)', () => {
    expect(caps.imageInput).toBe(true);
  });

  it('advertises native thread ops (fork/rollback/compact)', () => {
    expect(caps.fork).toBe(true);
    expect(caps.nativeFork).toBe(true);
    expect(caps.rollback).toBe(true);
    expect(caps.compact).toBe(true);
  });

  it('native fork is NOT cwd-scoped (thread/fork resumes cross-worktree)', () => {
    expect(caps.nativeForkCwdScoped).toBe(false);
  });

  it('does not yet advertise native skills (delivered as injected text until live-verified)', () => {
    expect(caps.nativeSkills).toBe(false);
  });
});
