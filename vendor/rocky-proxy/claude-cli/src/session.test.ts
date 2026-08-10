import { describe, expect, it } from 'vitest';
import { buildCliContent } from './session.js';

describe('buildCliContent', () => {
  it('returns a plain string for text-only messages', () => {
    expect(buildCliContent({ text: 'hi' })).toBe('hi');
  });

  it('PREFERS extracted text over the (unverified) native document block', () => {
    // A PDF carries both text and base64; claude-cli must use the text block.
    const blocks = buildCliContent({
      text: 'read it',
      attachments: [
        { kind: 'document', name: 'q3.pdf', text: 'page one', base64: 'JVBER=', mediaType: 'application/pdf' },
      ],
    }) as Array<Record<string, unknown>>;
    const doc = blocks.find((b) => b.type === 'document');
    const textBlocks = blocks.filter((b) => b.type === 'text');
    expect(doc).toBeUndefined();
    expect(textBlocks.some((b) => String(b.text).includes('page one'))).toBe(true);
  });

  it('falls back to a document block only when there is no extracted text', () => {
    const blocks = buildCliContent({
      text: '',
      attachments: [{ kind: 'document', name: 'scan.pdf', base64: 'JVBER=', mediaType: 'application/pdf' }],
    }) as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe('document');
  });

  it('preserves attachment order across mixed attachments', () => {
    const blocks = buildCliContent({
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
