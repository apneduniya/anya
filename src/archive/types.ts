/**
 * The raw chat/attachment archive — distinct from `memory/`'s extracted
 * facts (agents/architecture/memory.md) and from `history.ts`'s last-10-
 * messages window. This is verbatim retrieval over everything captured,
 * scoped by who's asking, never summarized.
 */
import type { AttachmentStatus } from "../attachments/repository.js";
import type { AttachmentKind, Jid } from "../transport/types.js";

export interface ArchiveAttachment {
  readonly r2Key: string;
  readonly kind: AttachmentKind;
  readonly mimeType: string;
  readonly fileName: string | null;
  readonly status: AttachmentStatus;
}

export interface ArchiveSearchResult {
  readonly messageId: string;
  readonly chatId: string;
  readonly isGroup: boolean;
  readonly senderJid: Jid;
  readonly senderName: string | null;
  readonly body: string;
  readonly sentAt: Date;
  /** `null` when this message carried no attachment — never guessed at;
   * `attachments/repository.ts`'s own row is the only source of truth. */
  readonly attachment: ArchiveAttachment | null;
}
