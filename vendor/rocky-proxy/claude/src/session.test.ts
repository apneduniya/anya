import { describe, expect, it } from 'vitest';
import { buildClaudeContent } from './session.js';

describe('buildClaudeContent', () => {
  it('returns a plain string for text-only messages', () => {
    expect(buildClaudeContent({ text: 'hello' })).toBe('hello');
    expect(buildClaudeContent({ text: 'hello', attachments: [] })).toBe('hello');
  });

  it('keeps the existing image path (base64 image block after text)', () => {
    const blocks = buildClaudeContent({
      text: 'look',
      attachments: [{ kind: 'image', data: 'abc=', mediaType: 'image/png', name: 's.png' }],
    });
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc=' } },
    ]);
  });

  it('sends a PDF as a native document block (base64)', () => {
    const blocks = buildClaudeContent({
      text: 'summarize',
      attachments: [
        { kind: 'document', name: 'q3.pdf', base64: 'JVBER=', mediaType: 'application/pdf' },
      ],
    }) as Array<Record<string, unknown>>;
    expect(blocks[1]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER=' },
      title: 'q3.pdf',
    });
  });

  it('sends an extracted document as a labeled text block', () => {
    const blocks = buildClaudeContent({
      text: '',
      attachments: [{ kind: 'document', name: 'p.xlsx', text: 'A,B\n1,2' }],
    }) as Array<Record<string, unknown>>;
    // No user text → no leading text block, just the document text block.
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe('text');
    expect(String(blocks[0].text)).toContain('[Attached file: p.xlsx]');
    expect(String(blocks[0].text)).toContain('A,B\n1,2');
  });

  it('preserves attachment order across mixed attachments', () => {
    const blocks = buildClaudeContent({
      text: 'read these',
      attachments: [
        { kind: 'image', data: 'abc=', mediaType: 'image/png', name: 's.png' },
        { kind: 'document', name: 'p.xlsx', text: 'A,B\n1,2' },
      ],
    }) as Array<Record<string, unknown>>;
    expect(blocks.map((block) => block.type)).toEqual(['text', 'image', 'text']);
    expect(String(blocks[2]?.text)).toContain('[Attached file: p.xlsx]');
  });
});
