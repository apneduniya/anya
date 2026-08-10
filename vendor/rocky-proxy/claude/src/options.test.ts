import { describe, expect, it } from 'vitest';
import { mapClaudeOptions } from './options.js';

describe('mapClaudeOptions fork mapping', () => {
  it('maps forkFrom to resume + forkSession:true (native fork)', () => {
    const mapped = mapClaudeOptions({ forkFrom: 'src-1' });
    expect(mapped.resume).toBe('src-1');
    expect(mapped.forkSession).toBe(true);
  });

  it('gives forkFrom precedence over resume', () => {
    const mapped = mapClaudeOptions({ resume: 'plain', forkFrom: 'fork-src' });
    expect(mapped.resume).toBe('fork-src');
    expect(mapped.forkSession).toBe(true);
  });

  it('passes plain resume through without forcing forkSession', () => {
    const mapped = mapClaudeOptions({ resume: 'plain' });
    expect(mapped.resume).toBe('plain');
    expect(mapped.forkSession).toBeUndefined();
  });
});
