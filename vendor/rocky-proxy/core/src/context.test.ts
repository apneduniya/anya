import { describe, expect, it } from 'vitest';
import { buildContextWindow, modelContextWindow } from './context.js';

describe('modelContextWindow', () => {
  it('defaults to 200k for Claude / unknown models', () => {
    expect(modelContextWindow('claude-opus-4-8')).toBe(200_000);
    expect(modelContextWindow(undefined)).toBe(200_000);
    expect(modelContextWindow('something-unknown')).toBe(200_000);
  });

  it('resolves the larger window for GPT-5 / Codex-class models', () => {
    expect(modelContextWindow('gpt-5-codex')).toBe(272_000);
    expect(modelContextWindow('o4-mini')).toBe(272_000);
  });

  it('honors an explicit fallback', () => {
    expect(modelContextWindow('mystery', 128_000)).toBe(128_000);
  });
});

describe('buildContextWindow', () => {
  it('computes percent against the model window', () => {
    expect(buildContextWindow(50_000, { model: 'claude-opus-4-8' })).toEqual({
      usedTokens: 50_000,
      maxTokens: 200_000,
      usedPercent: 25,
    });
  });

  it('prefers a provider-reported window over the model table', () => {
    expect(buildContextWindow(136_000, { reportedWindow: 272_000 })).toEqual({
      usedTokens: 136_000,
      maxTokens: 272_000,
      usedPercent: 50,
    });
  });

  it('caps at 100% and rounds', () => {
    expect(buildContextWindow(250_000, { reportedWindow: 200_000 })?.usedPercent).toBe(100);
    expect(buildContextWindow(199_999, { reportedWindow: 200_000 })?.usedPercent).toBe(100);
  });

  it('returns undefined for non-positive usage or window', () => {
    expect(buildContextWindow(0, { model: 'claude' })).toBeUndefined();
    expect(buildContextWindow(-5, { model: 'claude' })).toBeUndefined();
    expect(buildContextWindow(10, { reportedWindow: 0 })).toEqual({
      usedTokens: 10,
      maxTokens: 200_000,
      usedPercent: 0,
    });
  });
});
