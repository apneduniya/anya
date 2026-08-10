import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentAttachment, ImageAttachment } from '@rocky-proxy/core';
import { describe, expect, it } from 'vitest';
import { buildCodexInput, stageCodexImage } from './attachments.js';

// 1x1 transparent PNG.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const img = (over: Partial<ImageAttachment> = {}): ImageAttachment => ({
  kind: 'image',
  data: PNG_B64,
  mediaType: 'image/png',
  name: 'shot.png',
  ...over,
});

// Each test gets an isolated staging dir under the OS temp root.
const dirFor = (name: string) => join(tmpdir(), `rocky-codex-test-${name}`);

describe('stageCodexImage', () => {
  it('writes the decoded bytes to a content-hashed path and is idempotent', () => {
    const dir = dirFor('stage');
    const p1 = stageCodexImage(img(), dir);
    const p2 = stageCodexImage(img(), dir);
    expect(p1).toBe(p2); // same bytes → same path
    expect(p1.startsWith(dir)).toBe(true);
    expect(p1.endsWith('.png')).toBe(true);
    expect(readFileSync(p1)).toEqual(Buffer.from(PNG_B64, 'base64'));
  });

  it('picks the extension from the media type', () => {
    const dir = dirFor('ext');
    expect(stageCodexImage(img({ mediaType: 'image/jpeg' }), dir).endsWith('.jpg')).toBe(true);
    expect(stageCodexImage(img({ mediaType: 'image/webp' }), dir).endsWith('.webp')).toBe(true);
  });
});

describe('buildCodexInput', () => {
  it('maps an image to a localImage item pointing at a real file', () => {
    const dir = dirFor('one-image');
    const { input, imageErrors } = buildCodexInput(
      { text: 'what is this?', attachments: [img()] },
      dir
    );
    expect(imageErrors).toEqual([]);
    expect(input).toHaveLength(2);
    expect(input[0]).toEqual({ type: 'text', text: 'what is this?', text_elements: [] });
    expect(input[1]).toMatchObject({ type: 'localImage' });
    const item = input[1] as { type: 'localImage'; path: string };
    expect(readFileSync(item.path)).toEqual(Buffer.from(PNG_B64, 'base64'));
  });

  it('sends an image-only message with no empty text item', () => {
    const dir = dirFor('image-only');
    const { input } = buildCodexInput({ text: '', attachments: [img()] }, dir);
    expect(input).toHaveLength(1);
    expect(input[0]!.type).toBe('localImage');
  });

  it('appends document text to the prompt and never emits it as an item', () => {
    const dir = dirFor('doc');
    const doc: DocumentAttachment = { kind: 'document', name: 'q3.csv', text: 'a,b\n1,2' };
    const { input, skippedDocs } = buildCodexInput({ text: 'summarize', attachments: [doc] }, dir);
    expect(skippedDocs).toBe(0);
    expect(input).toHaveLength(2);
    expect(input[0]).toEqual({ type: 'text', text: 'summarize', text_elements: [] });
    expect((input[1] as { text: string }).text).toContain('[Attached file: q3.csv]');
    expect((input[1] as { text: string }).text).toContain('a,b');
  });

  it('flags a document that carries no inlineable text', () => {
    const dir = dirFor('doc-empty');
    const doc: DocumentAttachment = { kind: 'document', name: 'scan.pdf', base64: 'AAAA' };
    const { skippedDocs } = buildCodexInput({ text: 'read it', attachments: [doc] }, dir);
    expect(skippedDocs).toBe(1);
  });

  it('guarantees at least one input item for an empty message', () => {
    const dir = dirFor('empty');
    const { input } = buildCodexInput({ text: '' }, dir);
    expect(input).toEqual([{ type: 'text', text: '', text_elements: [] }]);
  });

  it('carries text, a document, and an image together', () => {
    const dir = dirFor('mixed');
    const doc: DocumentAttachment = { kind: 'document', name: 'n.txt', text: 'ZEBRA' };
    const { input } = buildCodexInput({ text: 'hi', attachments: [doc, img()] }, dir);
    expect(input).toHaveLength(3);
    expect(input[0]).toEqual({ type: 'text', text: 'hi', text_elements: [] });
    expect((input[1] as { text: string }).text).toContain('[Attached file: n.txt]');
    expect(input[2]!.type).toBe('localImage');
  });

  it('preserves attachment order when documents and images are interleaved', () => {
    const dir = dirFor('ordered');
    const doc: DocumentAttachment = { kind: 'document', name: 'n.txt', text: 'ZEBRA' };
    const { input } = buildCodexInput({ text: 'hi', attachments: [img(), doc] }, dir);
    expect(input[0]).toEqual({ type: 'text', text: 'hi', text_elements: [] });
    expect(input[1]!.type).toBe('localImage');
    expect(input[2]).toEqual({
      type: 'text',
      text: '[Attached file: n.txt]\nZEBRA',
      text_elements: [],
    });
  });

  it('maps a file reference to a native mention item (basename + path)', () => {
    const dir = dirFor('mention');
    const { input } = buildCodexInput(
      { text: 'check this', attachments: [{ kind: 'file', path: 'src/app/main.ts' }] },
      dir
    );
    expect(input).toEqual([
      { type: 'text', text: 'check this', text_elements: [] },
      { type: 'mention', name: 'main.ts', path: 'src/app/main.ts' },
    ]);
  });

  it('maps resolved skills to native skill items', () => {
    const dir = dirFor('skill');
    const { input } = buildCodexInput(
      {
        text: 'use it',
        skills: [{ name: 'Summarize', path: '/home/u/.agentskills/summarize/SKILL.md' }],
      },
      dir
    );
    expect(input).toEqual([
      { type: 'text', text: 'use it', text_elements: [] },
      { type: 'skill', name: 'Summarize', path: '/home/u/.agentskills/summarize/SKILL.md' },
    ]);
  });
});
