/**
 * `searchArchive` — the one entry point the chat archive plan's Phase 2
 * calls for. Filtered by the ASKER's role: a group message is visible to
 * anyone; a DM message is visible **only to its own participant, no
 * exception** — no organiser bypass, unlike `memory/repository.ts`'s
 * `recallRelevantMemories` (which does have one, via `organiser_scope`, for
 * `"organisers"`-scope *memories*, a different resource entirely). This
 * file's own `ArchiveAsker` doc comment below has the full story: an
 * organiser-role DM exception existed here once too, and was deliberately
 * removed 2026-08-12 as the largest privacy surface in the system — this
 * header previously (wrongly) still described that removed exception as
 * current, corrected 2026-08-16 after the mismatch was found.
 *
 * A DM's `messages.chatId` IS the human participant's own JID — WhatsApp
 * has no separate "room" for a 1:1 chat, the chat id is the peer's jid in
 * both directions (confirmed against how `recordInboundMessage`/
 * `recordOutboundMessage` populate it) — so no extra column is needed to
 * know who a DM belongs to; `chatId` already says so whenever `isGroup`
 * is false.
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { attachments, contacts, messages } from "../db/schema.js";
import type { Jid } from "../transport/types.js";
import { grantedIntoGroup, grantedToAsker } from "../scope/index.js";
import type { TurnScope } from "../scope/index.js";
import type { ArchiveAttachment, ArchiveSearchResult } from "./types.js";

/** Capped, same reasoning as memory.md's own recall cap — an unbounded
 * result set is both a cost and an attention problem for whatever consumes
 * this (a tool result, ultimately a model prompt). */
export const SEARCH_LIMIT = 10;

export interface ArchiveAsker {
  readonly askerJid: Jid;
  /**
   * Every group the asker is *currently* in (`identity/sync.ts`'s
   * `loadGroupMemberships`). Empty means no group message is visible.
   *
   * Replaces the `isOrganiser` field this interface used to carry. That flag
   * resolved to `visibility = undefined` — an entirely unfiltered read over
   * every message ever recorded, including every private DM, verbatim. It was
   * the largest privacy surface in the system and was recorded in no ADR;
   * removed by decision on 2026-08-12 (plan 0001 §6 Q1, "personal DMs are
   * readable by nobody but their participants, no role exception").
   */
  readonly groupJids: ReadonlySet<Jid>;
  /** Role tiers the asker holds (`identity/loadHeldRoleTierIds`), for matching
   * `role`-subject grants on individual messages. Empty means none apply. */
  readonly roleTierIds: ReadonlySet<string>;
}

/**
 * The two-question visibility rule, shared by search and by the retrieval
 * re-check so they cannot drift — the SQL form of `scope/visible.ts`.
 *
 * **Entitlement**: a group message needs current membership of *that* group;
 * a DM needs the asker to be its participant (a DM's `chatId` IS the peer's
 * JID, so no extra column is needed to know whose it is).
 *
 * **Room**: inside a group, only that same group's messages may surface. A DM
 * is the narrowest room, so anything entitled may be repeated there — which
 * is what lets someone ask in their own DM for a poster posted to a group
 * they belong to (plan 0001, S10).
 */
function visibilityFor(asker: ArchiveAsker, turn: TurnScope) {
  const groupJids = [...asker.groupJids];

  const entitlement = or(
    // No groups contributes no clause at all: `inArray` with an empty list is
    // not portable, and "member of nothing" must deny rather than degrade
    // into an always-true comparison.
    groupJids.length > 0
      ? and(eq(messages.isGroup, true), inArray(messages.chatId, groupJids))
      : undefined,
    and(eq(messages.isGroup, false), eq(messages.chatId, asker.askerJid)),
    // Grants widen access, so they belong in the WHERE for the same reason as
    // in `memory/repository.ts`: a row the base scope excludes is never in the
    // result set to be re-admitted afterwards.
    grantedToAsker("message", messages.id, {
      jid: asker.askerJid,
      groupJids: asker.groupJids,
      roleTierIds: asker.roleTierIds,
    }),
  );

  // A message explicitly shared into this group is speakable here even though
  // it was not posted here — the same room-widening `memory/repository.ts`
  // applies, and without it an approved share would silently do nothing.
  const room =
    turn.kind === "dm"
      ? undefined
      : or(
          and(eq(messages.isGroup, true), eq(messages.chatId, turn.groupJid)),
          grantedIntoGroup("message", messages.id, turn.groupJid),
        );

  return and(entitlement, room);
}

interface SearchRow {
  readonly messageId: string;
  readonly chatId: string;
  readonly isGroup: boolean;
  readonly senderJid: string;
  readonly senderName: string | null;
  readonly body: string;
  readonly sentAt: Date;
  readonly attachmentR2Key: string | null;
  readonly attachmentKind: ArchiveAttachment["kind"] | null;
  readonly attachmentMimeType: string | null;
  readonly attachmentFileName: string | null;
  readonly attachmentStatus: "stored" | "evicted" | "failed" | null;
}

function toAttachment(row: SearchRow): ArchiveAttachment | null {
  if (
    row.attachmentR2Key === null ||
    row.attachmentKind === null ||
    row.attachmentMimeType === null ||
    row.attachmentStatus === null
  ) {
    return null;
  }
  return {
    r2Key: row.attachmentR2Key,
    kind: row.attachmentKind,
    mimeType: row.attachmentMimeType,
    fileName: row.attachmentFileName,
    status: row.attachmentStatus,
  };
}

function toResult(row: SearchRow): ArchiveSearchResult {
  return {
    messageId: row.messageId,
    chatId: row.chatId,
    isGroup: row.isGroup,
    senderJid: row.senderJid as Jid,
    senderName: row.senderName,
    body: row.body,
    sentAt: row.sentAt,
    attachment: toAttachment(row),
  };
}

/**
 * Relevance (native Postgres full-text over the message body AND, when
 * present, the attachment's file name — "find the poster" should match
 * whether "poster" was said in the caption or is literally the file name)
 * then recency, asker-role-filtered, capped at `SEARCH_LIMIT`. A blank
 * `queryText` degrades to a plain recency-ordered read (still filtered)
 * rather than calling `plainto_tsquery` on empty input, which would throw.
 */
export async function searchArchive(
  db: Db,
  asker: ArchiveAsker,
  turn: TurnScope,
  queryText: string,
): Promise<readonly ArchiveSearchResult[]> {
  const baseWhere = visibilityFor(asker, turn);

  const selection = {
    messageId: messages.id,
    chatId: messages.chatId,
    isGroup: messages.isGroup,
    senderJid: messages.senderJid,
    senderName: contacts.pushName,
    body: messages.body,
    sentAt: messages.sentAt,
    attachmentR2Key: attachments.r2Key,
    attachmentKind: attachments.kind,
    attachmentMimeType: attachments.mimeType,
    attachmentFileName: attachments.fileName,
    attachmentStatus: attachments.status,
  };

  const trimmed = queryText.trim();
  if (trimmed.length === 0) {
    const rows = await db
      .select(selection)
      .from(messages)
      .leftJoin(contacts, eq(contacts.jid, messages.senderJid))
      .leftJoin(attachments, eq(attachments.messageId, messages.id))
      .where(baseWhere)
      .orderBy(desc(messages.sentAt))
      .limit(SEARCH_LIMIT);
    return rows.map(toResult);
  }

  // Dots become spaces in the file name specifically — verified against a
  // real query that Postgres's default parser treats "word.ext" (no
  // surrounding space) as a single indivisible "file" token *including*
  // the extension, so a plain keyword search for "poster" would otherwise
  // never match a stored "EventPoster.pdf": `to_tsvector` produced
  // `'eventposter.pdf':1`, one token, not two, and a query for "poster"
  // alone can't equal that whole compound token. Splitting on the dot
  // turns the extension into its own separately-searchable word too (a
  // real bonus: "find the pdf" becomes possible), not just a workaround.
  const searchableText = sql`coalesce(${messages.body}, '') || ' ' || replace(coalesce(${attachments.fileName}, ''), '.', ' ')`;
  const rank = sql<number>`ts_rank(to_tsvector('english', ${searchableText}), plainto_tsquery('english', ${trimmed}))`;
  const rows = await db
    .select(selection)
    .from(messages)
    .leftJoin(contacts, eq(contacts.jid, messages.senderJid))
    .leftJoin(attachments, eq(attachments.messageId, messages.id))
    .where(
      and(
        baseWhere,
        sql`to_tsvector('english', ${searchableText}) @@ plainto_tsquery('english', ${trimmed})`,
      ),
    )
    .orderBy(desc(rank), desc(messages.sentAt))
    .limit(SEARCH_LIMIT);
  return rows.map(toResult);
}

/**
 * The re-check `send_attachment` (chat archive plan Phase 3) needs before
 * ever handing bytes back: a `messageId` is just an opaque string once it
 * leaves `searchArchive`'s own output, and nothing stops a model from being
 * steered into naming one it never actually saw in a real search result —
 * so visibility is enforced HERE too, independently, using the exact same
 * rule `searchArchive` already applies, never assumed from "the model must
 * have gotten this from its own search." `null` covers every reason this
 * could fail (message doesn't exist, asker isn't entitled to see it, no
 * attachment exists, or it's no longer `status: "stored"`) without
 * distinguishing which — the same "don't leak which reason" posture
 * `memory/repository.ts`'s `forgetMemory` already takes for the analogous
 * self-service-boundary case.
 */
export async function getVisibleAttachmentForMessage(
  db: Db,
  asker: ArchiveAsker,
  turn: TurnScope,
  messageId: string,
): Promise<ArchiveAttachment | null> {
  const visibility = visibilityFor(asker, turn);

  const row = await db
    .select({
      r2Key: attachments.r2Key,
      kind: attachments.kind,
      mimeType: attachments.mimeType,
      fileName: attachments.fileName,
      status: attachments.status,
    })
    .from(messages)
    .innerJoin(attachments, eq(attachments.messageId, messages.id))
    .where(and(eq(messages.id, messageId), visibility))
    .limit(1);

  const found = row[0];
  if (!found || found.status !== "stored") return null;
  return found;
}
