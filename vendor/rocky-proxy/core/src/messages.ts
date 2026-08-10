/**
 * Rich message input primitives for {@link AgentSession.send} / {@link AgentSession.steer}.
 *
 * A plain `string` is always accepted as shorthand for `{ text }` with no attachments.
 * Pass a {@link MessageInput} when attaching images or file references.
 */

/**
 * An inline image attachment. The image is base64-encoded and sent directly in
 * the message — no server-side storage. Supported MIME types match what
 * Claude's API accepts; backends that don't support images receive the text
 * content only and emit a non-fatal error.
 */
export interface ImageAttachment {
  kind: 'image';
  /** Raw base64-encoded image bytes (no `data:…;base64,` URI prefix). */
  data: string;
  /** MIME type of the image. */
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** Original filename, used for UI display only. */
  name?: string;
}

/**
 * A file reference inserted via an `@`-mention in the composer. The path is
 * relative to the session cwd. It is kept as a distinct type for provider- or
 * feature-specific handling; note that on its own it carries no content, so an
 * adapter that receives one and does nothing with it delivers nothing to the
 * model. Uploaded documents use {@link DocumentAttachment} (which carries the
 * already-extracted content) rather than this bare reference.
 */
export interface FileReference {
  kind: 'file';
  /** Path relative to the session cwd, as resolved by `@`-autocomplete. */
  path: string;
}

/**
 * An uploaded document whose content has ALREADY been extracted in the desktop
 * app (main process). The proxy performs no parsing — it only maps the carried
 * content onto each provider's content-block shape. Delivering content inline
 * this way needs no agent tool call, so it reaches the model regardless of the
 * session's permission mode.
 *
 * Exactly one of `text` / `base64` is the payload:
 * - `text`  — extracted text/markdown (spreadsheets, docx, pptx) or raw source
 *   (text-native/code files, incl. html). The default path for every provider.
 * - `base64` + `mediaType` — raw bytes for a provider's native document block
 *   (currently PDF on Claude). Backends without native document support fall
 *   back to `text`.
 */
export interface DocumentAttachment {
  kind: 'document';
  /** Original filename — used to label the content for the model and in the UI. */
  name: string;
  /** Extracted text / raw source. Present for all providers except the native-block path. */
  text?: string;
  /** Raw base64 bytes (no `data:` prefix) for a native document block, e.g. a PDF. */
  base64?: string;
  /** MIME type accompanying `base64`, e.g. `application/pdf`. */
  mediaType?: string;
  /** True when `text` was capped; the full file is staged at {@link stagedPath}. */
  truncated?: boolean;
  /** In-workspace path of the full file (backstop the agent can read on request). */
  stagedPath?: string;
}

/** An attachment carried alongside a message turn. */
export type Attachment = ImageAttachment | FileReference | DocumentAttachment;

/**
 * A resolved skill reference: the display name and the on-disk path to its
 * `SKILL.md`. Carried on {@link MessageInput.skills} so a backend that supports
 * native skill invocation (Codex `skill` UserInput) can load it directly. Other
 * providers ignore this field and receive skills as injected text instead.
 */
export interface SkillReference {
  name: string;
  path: string;
}

/**
 * A rich user turn — text plus optional inline attachments.
 *
 * Adapters that cannot honour a particular attachment type (e.g. Codex with
 * images) emit a non-fatal `error` event and continue with the text content.
 */
export interface MessageInput {
  text: string;
  /**
   * Inline images and file references to include in this turn.
   * Order is preserved when building the provider's content block array.
   */
  attachments?: Attachment[];
  /**
   * Resolved skills to deliver as NATIVE skill items (Codex). Populated only for
   * providers that support native skills; other providers leave this unset and
   * receive skills as injected `<skill>` text. See {@link SkillReference}.
   */
  skills?: SkillReference[];
}

/**
 * Accepted by {@link AgentSession.send} and {@link AgentSession.steer}.
 * A bare string is equivalent to `{ text: string, attachments: [] }`.
 */
export type SendInput = string | MessageInput;

/** Normalize any {@link SendInput} to a {@link MessageInput}. */
export function toMessageInput(input: SendInput): MessageInput {
  return typeof input === 'string' ? { text: input } : input;
}

/**
 * Render a {@link DocumentAttachment}'s extracted content as a labeled plain-text
 * block for inline delivery. Used by every provider for text-carrying documents,
 * and as the fallback for providers without a native document block. Prefixes the
 * filename so the model can attribute the content, and — when the content was
 * capped — points the agent at the staged full file.
 */
export function formatDocumentText(att: DocumentAttachment): string {
  const header = `[Attached file: ${att.name}]`;
  const body = att.text ?? '';
  const footer = att.truncated
    ? `\n\n[Content truncated to fit. The complete file is available at: ${
        att.stagedPath ?? '(workspace)'
      } — read it if you need the full document.]`
    : '';
  return `${header}\n${body}${footer}`;
}
