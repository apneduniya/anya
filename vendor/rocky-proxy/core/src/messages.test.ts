import { describe, expect, it } from 'vitest';
import { type DocumentAttachment, formatDocumentText, toMessageInput } from './messages.js';

describe('toMessageInput', () => {
  it('wraps a bare string', () => {
    expect(toMessageInput('hi')).toEqual({ text: 'hi' });
  });
  it('passes a MessageInput through', () => {
    const input = { text: 'hi', attachments: [{ kind: 'file' as const, path: 'a.pdf' }] };
    expect(toMessageInput(input)).toBe(input);
  });
});

describe('formatDocumentText', () => {
  const base: DocumentAttachment = { kind: 'document', name: 'q3.csv', text: 'a,b\n1,2' };

  it('labels the content with the filename', () => {
    const out = formatDocumentText(base);
    expect(out.startsWith('[Attached file: q3.csv]\n')).toBe(true);
    expect(out).toContain('a,b\n1,2');
  });
  it('appends a truncation notice pointing at the staged file', () => {
    const out = formatDocumentText({ ...base, truncated: true, stagedPath: '/ws/uploads/q3.csv' });
    expect(out).toContain('truncated');
    expect(out).toContain('/ws/uploads/q3.csv');
  });
  it('omits the notice when not truncated', () => {
    expect(formatDocumentText(base)).not.toContain('truncated');
  });
  it('tolerates missing text', () => {
    expect(formatDocumentText({ kind: 'document', name: 'empty.txt' })).toBe(
      '[Attached file: empty.txt]\n'
    );
  });
});
