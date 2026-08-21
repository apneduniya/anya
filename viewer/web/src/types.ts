export type Source = "real" | "mock";

export interface SourceInfo {
  readonly id: Source;
  readonly label: string;
  readonly configured: boolean;
}

export interface ChatSummary {
  readonly chatId: string;
  readonly isGroup: boolean;
  readonly label: string;
  readonly lastMessageAt: string;
  readonly lastMessageSnippet: string;
  readonly messageCount: number;
}

export type AttachmentKind = "image" | "video" | "audio" | "document" | "sticker";

export interface AttachmentSummary {
  readonly id: string;
  readonly kind: AttachmentKind;
  readonly mimeType: string;
  readonly fileName: string | null;
  readonly fileSize: number | null;
  readonly status: "stored" | "evicted" | "failed";
}

export interface MessageView {
  readonly id: string;
  readonly senderJid: string;
  readonly senderName: string;
  readonly isAnya: boolean;
  readonly kind: string;
  readonly body: string;
  readonly sentAt: string;
  readonly retractedAt: string | null;
  readonly retractedReason: string | null;
  readonly attachments: readonly AttachmentSummary[];
}

export type MemoryScope = "private" | "organisers" | "group" | "internal";

export interface MemoryView {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly scopeGroupJid: string | null;
  readonly kind: string;
  readonly content: string;
  readonly authoredByJid: string;
  readonly observedAt: string;
  readonly confidence: number;
  readonly validTo: string | null;
  readonly forgottenReason: string | null;
}

export interface PersonMemories {
  readonly jid: string;
  readonly displayName: string;
  readonly bio: string | null;
  readonly socials: Record<string, string>;
  readonly memories: readonly MemoryView[];
}
