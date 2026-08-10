import { describe, expect, it } from 'vitest';
import { buildThreadStartParams, developerInstructionsFrom } from './options.js';

describe('developerInstructionsFrom', () => {
  it('returns undefined when no system prompt', () => {
    expect(developerInstructionsFrom(undefined)).toBeUndefined();
  });

  it('maps a bare string', () => {
    expect(developerInstructionsFrom('Be concise.')).toBe('Be concise.');
  });

  it('maps the { append } form', () => {
    expect(developerInstructionsFrom({ append: 'Workspace rules:\nBe concise.' })).toBe(
      'Workspace rules:\nBe concise.'
    );
  });

  it('treats blank instructions as none', () => {
    expect(developerInstructionsFrom('   ')).toBeUndefined();
    expect(developerInstructionsFrom({ append: '' })).toBeUndefined();
  });
});

describe('buildThreadStartParams', () => {
  it('maps systemPrompt to developerInstructions (additive, not baseInstructions)', () => {
    const params = buildThreadStartParams({ systemPrompt: { append: 'Be concise.' } });
    expect(params.developerInstructions).toBe('Be concise.');
    expect('baseInstructions' in params).toBe(false);
  });

  it('omits developerInstructions when there is no system prompt', () => {
    const params = buildThreadStartParams({ model: 'gpt-5.4' });
    expect(params.developerInstructions).toBeUndefined();
    expect(params.model).toBe('gpt-5.4');
  });
});
