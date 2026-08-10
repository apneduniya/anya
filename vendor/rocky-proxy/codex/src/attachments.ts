import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  type Attachment,
  formatDocumentText,
  type ImageAttachment,
  type SkillReference,
} from '@rocky-proxy/core';
import type { UserInput } from './protocol/index.js';

/** Map the image MIME types we accept to a file extension for the staged file. */
const MEDIA_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** Directory staged Codex images are written to. Overridable in tests. */
export function codexUploadsDir(): string {
  return join(tmpdir(), 'rocky-codex-uploads');
}

/**
 * Write a base64 image attachment to a file and return its absolute path.
 *
 * Codex's `app-server` carries an image as a `localImage` input item (a path it
 * reads itself when building the model request) rather than inline bytes. A
 * base64 `data:` URL in an `image` item would count against the app-server's
 * ~1 MiB turn-input limit (`input_too_large`) and fail on real screenshots, so
 * we always stage to disk — the same approach the omnigent reference client
 * uses. The filename is content-hashed so re-sending the same image reuses one
 * file instead of piling up duplicates.
 */
export function stageCodexImage(att: ImageAttachment, dir = codexUploadsDir()): string {
  const bytes = Buffer.from(att.data, 'base64');
  const ext = MEDIA_EXT[att.mediaType] ?? 'png';
  const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${ext}`;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  // Content-addressed: identical bytes → identical path, so skip a redundant write.
  if (!existsSync(file)) writeFileSync(file, bytes);
  return file;
}

export interface CodexInputResult {
  /** The `turn/start` / `turn/steer` input items. */
  input: UserInput[];
  /** Display names of images that could not be staged, for a non-fatal notice. */
  imageErrors: string[];
  /** Count of documents that carried no inlineable text (native-block-only). */
  skippedDocs: number;
}

/** The message fields the Codex input builder reads. */
export interface CodexInputMessage {
  text: string;
  attachments?: Attachment[];
  skills?: SkillReference[];
}

/**
 * Build the Codex turn input from a message: the user text, each document's
 * extracted text, one `localImage` per image, one `mention` per file reference,
 * and one native `skill` item per resolved skill.
 *
 * Kept as a pure-ish builder (only side effect is staging image files under
 * `dir`) so the mapping is unit-testable without a live app-server.
 */
export function buildCodexInput(msg: CodexInputMessage, dir = codexUploadsDir()): CodexInputResult {
  const { text } = msg;
  const atts = msg.attachments ?? [];

  let skippedDocs = 0;
  const input: UserInput[] = [];
  if (text) input.push({ type: 'text', text, text_elements: [] });

  // Native skill items (Codex loads the SKILL.md at `path`). Populated only for
  // Codex turns; other providers deliver skills as injected text.
  for (const skill of msg.skills ?? []) {
    input.push({ type: 'skill', name: skill.name, path: skill.path });
  }

  const imageErrors: string[] = [];
  for (const att of atts) {
    if (att.kind === 'document') {
      // Documents ride inline as their extracted text; this needs no tool call,
      // so it is independent of the permission mode. A document that carries
      // only raw bytes (native-block path, e.g. a PDF meant for Claude) has no
      // text here.
      if (att.text != null) {
        input.push({ type: 'text', text: formatDocumentText(att), text_elements: [] });
      } else {
        skippedDocs++;
      }
      continue;
    }
    if (att.kind === 'image') {
      try {
        input.push({ type: 'localImage', path: stageCodexImage(att, dir) });
      } catch {
        imageErrors.push(att.name ?? 'image');
      }
      continue;
    }
    // FileReference (kind: 'file') = a bare @-mention path (relative to the
    // session cwd). Codex resolves mentions natively, so emit a `mention`
    // UserInput item rather than dropping it (as the other providers do).
    if (att.kind === 'file') {
      input.push({ type: 'mention', name: basename(att.path), path: att.path });
      continue;
    }
  }

  // The app-server requires at least one input item; guarantee a text item for
  // the (degenerate) empty-message case.
  if (input.length === 0) input.push({ type: 'text', text: '', text_elements: [] });

  return { input, imageErrors, skippedDocs };
}
