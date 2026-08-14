/**
 * The `attachments` table's read/write surface — deliberately thin, matching
 * what the chat archive plan's Phase 1 actually needs: record what was
 * captured, look it up by the message it arrived in, mark it evicted. `db`
 * is a parameter, not an import, matching every other repository here.
 */
import { and, asc, eq, inArray, isNull, lt } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { attachments, messages } from "../db/schema.js";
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

/**
 * Message ids that should have a stored attachment but have no `attachments`
 * row — the orphan candidates for the eviction sweep.
 *
 * `captureAttachment` writes to two systems that cannot share a transaction: it
 * puts the object in R2, then inserts the row. If the insert fails — a Postgres
 * blip between two awaits — the object stays and nothing in the codebase can find
 * it. `AttachmentStore` deliberately exposes only `put`/`get`/`delete` with no
 * `list()`, and `loadStoredBefore` reads the database, so every existing path
 * misses it. An object nobody can enumerate is one that outlives its retention
 * window and cannot be erased on request, which is the part that matters.
 *
 * The fix is possible only because the R2 key is **deterministic** —
 * `attachments/<messageId>` — so an orphan is recomputable from `messages`, which
 * persists. That is why the answer is a sweep rather than reordering the two
 * writes: reordering swaps an invisible orphan for a visible row pointing at
 * nothing, and does not close the window, because any two-system write has one.
 *
 * Returns candidates, not confirmed orphans: most attachment-bearing messages
 * whose row is missing never had an object at all (capture skipped, R2
 * unconfigured, the download failed). The caller deletes by key regardless, which
 * is safe because R2's delete is idempotent server-side for a missing key.
 */
export async function loadAttachmentOrphanCandidates(
  db: Db,
  olderThan: Date,
): Promise<readonly string[]> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .leftJoin(attachments, eq(attachments.messageId, messages.id))
    .where(
      and(
        inArray(messages.kind, ATTACHMENT_BEARING_KINDS),
        lt(messages.sentAt, olderThan),
        isNull(attachments.id),
      ),
    )
    .orderBy(asc(messages.sentAt));
  return rows.map((r) => r.id);
}

/** The `messages.kind` values that can carry a downloadable attachment —
 * `text` and `poll` never do, so excluding them keeps the sweep from issuing a
 * delete per ordinary chat message. */
const ATTACHMENT_BEARING_KINDS = [
  "image",
  "video",
  "audio",
  "document",
  "sticker",
] as const;
