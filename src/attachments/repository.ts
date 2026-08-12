/**
 * The `attachments` table's read/write surface — deliberately thin, matching
 * what the chat archive plan's Phase 1 actually needs: record what was
 * captured, look it up by the message it arrived in, mark it evicted. `db`
 * is a parameter, not an import, matching every other repository here.
 */
import { and, asc, eq, lt } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { attachments } from "../db/schema.js";
import type { AttachmentKind } from "../transport/types.js";

export type AttachmentStatus = "stored" | "evicted" | "failed";

export interface AttachmentRow {
  readonly id: string;
  readonly messageId: string;
  readonly r2Key: string;
  readonly kind: AttachmentKind;
  readonly mimeType: string;
  readonly fileSize: number | null;
  readonly fileName: string | null;
  readonly status: AttachmentStatus;
  readonly capturedAt: Date;
  readonly evictedAt: Date | null;
}

export interface NewAttachment {
  readonly messageId: string;
  readonly r2Key: string;
  readonly kind: AttachmentKind;
  readonly mimeType: string;
  readonly fileSize?: number | null;
  readonly fileName?: string | null;
  readonly status?: AttachmentStatus;
}

function toAttachmentRow(row: typeof attachments.$inferSelect): AttachmentRow {
  return {
    id: row.id,
    messageId: row.messageId,
    r2Key: row.r2Key,
    kind: row.kind,
    mimeType: row.mimeType,
    fileSize: row.fileSize,
    fileName: row.fileName,
    status: row.status,
    capturedAt: row.capturedAt,
    evictedAt: row.evictedAt,
  };
}

export async function recordAttachment(
  db: Db,
  attachment: NewAttachment,
): Promise<AttachmentRow> {
  const [row] = await db
    .insert(attachments)
    .values({
      messageId: attachment.messageId,
      r2Key: attachment.r2Key,
      kind: attachment.kind,
      mimeType: attachment.mimeType,
      fileSize: attachment.fileSize ?? null,
      fileName: attachment.fileName ?? null,
      status: attachment.status ?? "stored",
    })
    .returning();
  if (!row) throw new Error("recordAttachment: insert returned no row");
  return toAttachmentRow(row);
}

/**
 * `null` if this message never had an attachment captured, or capture
 * failed — never thrown, matching the "honest I can't find it" requirement
 * upstream callers build on.
 *
 * ⚠️ **Ungated: takes a bare `messageId` and applies no visibility check.**
 * Currently reached only from tests, and it must stay that way. Anything on a
 * tool path wants `archive/repository.ts`'s `getVisibleAttachmentForMessage`,
 * which takes the asker and the turn's scope and re-checks entitlement before
 * handing back bytes.
 *
 * The distinction is not theoretical: a visibility-skipping read reached from
 * a tool is exactly how `whatdoyouknow` printed a member's private memory into
 * the group chat (fixed 2026-08-12, see `agent/turn.ts`). A `messageId` is an
 * opaque string once a model holds one, and nothing stops it naming one it
 * never legitimately saw.
 */
export async function getAttachmentForMessage(
  db: Db,
  messageId: string,
): Promise<AttachmentRow | null> {
  const row = await db.query.attachments.findFirst({
    where: eq(attachments.messageId, messageId),
  });
  return row ? toAttachmentRow(row) : null;
}

export async function markEvicted(
  db: Db,
  id: string,
  evictedAt: Date,
): Promise<void> {
  await db
    .update(attachments)
    .set({ status: "evicted", evictedAt })
    .where(eq(attachments.id, id));
}

/** What the scheduled eviction job (chat archive plan Phase 4) reads —
 * every currently-`stored` row captured before `olderThan`, oldest first,
 * so it can delete the R2 object and then call `markEvicted` for each. */
export async function loadStoredBefore(
  db: Db,
  olderThan: Date,
): Promise<readonly AttachmentRow[]> {
  const rows = await db
    .select()
    .from(attachments)
    .where(
      and(
        eq(attachments.status, "stored"),
        lt(attachments.capturedAt, olderThan),
      ),
    )
    .orderBy(asc(attachments.capturedAt));
  return rows.map(toAttachmentRow);
}
