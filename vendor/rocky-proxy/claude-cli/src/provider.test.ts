import { describe, expect, it } from 'vitest';
import { ClaudeCliProvider } from './provider.js';

describe('ClaudeCliProvider capabilities', () => {
  const caps = new ClaudeCliProvider().capabilities();

  it('advertises native fork (via --resume <id> --fork-session)', () => {
    expect(caps.nativeFork).toBe(true);
    expect(caps.fork).toBe(true);
  });

  it('marks native fork as cwd-scoped (--resume reads a cwd-scoped transcript)', () => {
    // Callers must fall back to the transcript-clone fork when the fork lands in a
    // different worktree than the source, else `claude --resume <id>` can't find it.
    expect(caps.nativeForkCwdScoped).toBe(true);
  });

  it('does NOT advertise rollback/compact (no rewind/manual-compact RPC on the CLI)', () => {
    // Guards the safety invariant: flipping nativeFork must not imply rewind/compact.
    expect(caps.rollback).toBe(false);
    expect(caps.compact).toBe(false);
  });

  it('advertises runtime MCP + image input', () => {
    expect(caps.mcpRuntime).toBe(true);
    expect(caps.imageInput).toBe(true);
  });
});
