import { Hono } from "hono";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb, describeSources, HttpError, schema, type Source } from "./db.js";
import { getAttachmentStore } from "./attachments.js";

const {
  organizations,
  contacts,
  directoryProfiles,
  chapterGroups,
  messages,
  memories,
  attachments,
  automations,
} = schema;

export const app = new Hono();

function sourceFrom(c: { req: { query: (k: string) => string | undefined } }): Source {
  const raw = c.req.query("source");
  if (raw !== "real" && raw !== "mock") {
    throw new HttpError(400, `?source= must be "real" or "mock", got ${JSON.stringify(raw)}`);
  }
  return raw;
}

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: err.message }, err.status as 400);
  }
  // eslint-disable-next-line no-console -- this is a standalone local tool, not the main app's pino pipeline
  console.error(err);
  return c.json({ error: "internal error — see the server's own terminal output" }, 500);
});

app.get("/api/sources", (c) => c.json({ sources: describeSources() }));

app.get("/api/orgs", async (c) => {
  const db = getDb(sourceFrom(c));
  const rows = await db
    .select({ id: organizations.id, slug: organizations.slug, name: organizations.name })
    .from(organizations);
  return c.json({ orgs: rows });
});

/**
 * One row per distinct chat this database has any `messages` row for —
 * deliberately not scoped to `chapter_groups` (a message can exist from a
 * group that was never configured, or no longer is; the point of this tool
 * is to see everything actually stored, per the operator's own ask).
 *
 * `DISTINCT ON` (a real query builder gap in drizzle — there is no
 * type-safe wrapper for it) is the standard Postgres way to get "the latest
 * row per group" in one pass, and it's covered by the existing
 * `messages_chat_sent_idx (chat_id, sent_at)` index.
 */
app.get("/api/chats", async (c) => {
  const db = getDb(sourceFrom(c));
  const latest = await db.execute<{
    chat_id: string;
    is_group: boolean;
    sent_at: string;
    body: string;
    kind: string;
  }>(sql`
    SELECT DISTINCT ON (chat_id) chat_id, is_group, sent_at, body, kind
    FROM messages
    ORDER BY chat_id, sent_at DESC
  `);
  const counts = await db.execute<{ chat_id: string; count: string }>(sql`
    SELECT chat_id, count(*)::text AS count FROM messages GROUP BY chat_id
  `);
  const countByChat = new Map(counts.map((r) => [r.chat_id, Number(r.count)]));

  const groupJids = latest.filter((r) => r.is_group).map((r) => r.chat_id);
  const dmJids = latest.filter((r) => !r.is_group).map((r) => r.chat_id);

  const groupLabels = groupJids.length
    ? await db
        .select({ jid: chapterGroups.jid, label: chapterGroups.label })
        .from(chapterGroups)
        .where(inArray(chapterGroups.jid, groupJids))
    : [];
  const groupLabelByJid = new Map(groupLabels.map((r) => [r.jid, r.label]));

  const dmNames = dmJids.length ? await resolveDisplayNames(db, dmJids) : new Map();

  const chats = latest
    .map((r) => ({
      chatId: r.chat_id,
      isGroup: r.is_group,
      label: r.is_group
        ? (groupLabelByJid.get(r.chat_id) ?? `${r.chat_id} (not configured)`)
        : (dmNames.get(r.chat_id) ?? r.chat_id),
      lastMessageAt: r.sent_at,
      lastMessageSnippet: snippet(r.kind, r.body),
      messageCount: countByChat.get(r.chat_id) ?? 0,
    }))
    .sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : -1));

  return c.json({ chats });
});

function snippet(kind: string, body: string): string {
  if (kind !== "text") return `[${kind}]${body ? ` ${body}` : ""}`;
  return body.length > 120 ? `${body.slice(0, 120)}…` : body;
}

async function resolveDisplayNames(
  db: ReturnType<typeof getDb>,
  jids: readonly string[],
): Promise<Map<string, string>> {
  const profiles = await db
    .select({ jid: directoryProfiles.contactJid, name: directoryProfiles.displayName })
    .from(directoryProfiles)
    .where(inArray(directoryProfiles.contactJid, [...jids]));
  const contactRows = await db
    .select({ jid: contacts.jid, name: contacts.pushName })
    .from(contacts)
    .where(inArray(contacts.jid, [...jids]));
  const byJid = new Map<string, string>();
  for (const row of contactRows) if (row.name) byJid.set(row.jid, row.name);
  for (const row of profiles) if (row.name) byJid.set(row.jid, row.name); // profile display name wins
  return byJid;
}

/**
 * Newest-first, cursor-paginated on `sentAt` — the same column
 * `messages_chat_sent_idx` already indexes. `cursor` is the previous page's
 * oldest `sentAt`; the client keeps requesting older pages while scrolling
 * up, mirroring how a real WhatsApp thread loads.
 */
app.get("/api/chats/:chatId/messages", async (c) => {
  const db = getDb(sourceFrom(c));
  const chatId = c.req.param("chatId");
  const limit = Math.min(Number(c.req.query("limit") ?? "50") || 50, 200);
  const cursor = c.req.query("cursor");

  const where = cursor
    ? and(eq(messages.chatId, chatId), lt(messages.sentAt, new Date(cursor)))
    : eq(messages.chatId, chatId);

  const rows = await db
    .select()
    .from(messages)
    .where(where)
    .orderBy(desc(messages.sentAt))
    .limit(limit);

  const senderJids = [...new Set(rows.map((r) => r.senderJid))];
  const names = senderJids.length ? await resolveDisplayNames(db, senderJids) : new Map();

  const messageIds = rows.map((r) => r.id);
  const atts = messageIds.length
    ? await db.select().from(attachments).where(inArray(attachments.messageId, messageIds))
    : [];
  const attByMessage = new Map<string, (typeof atts)[number][]>();
  for (const a of atts) {
    const list = attByMessage.get(a.messageId) ?? [];
    list.push(a);
    attByMessage.set(a.messageId, list);
  }

  const out = rows.map((m) => ({
    id: m.id,
    senderJid: m.senderJid,
    senderName: names.get(m.senderJid) ?? m.senderJid,
    isAnya: m.senderJid === "anya@s.whatsapp.net",
    kind: m.kind,
    body: m.body,
    sentAt: m.sentAt,
    retractedAt: m.retractedAt,
    retractedReason: m.retractedReason,
    attachments: (attByMessage.get(m.id) ?? []).map((a) => ({
      id: a.id,
      kind: a.kind,
      mimeType: a.mimeType,
      fileName: a.fileName,
      fileSize: a.fileSize,
      status: a.status,
    })),
  }));

  return c.json({
    messages: out,
    // Oldest sentAt in *this* page — the next page's cursor. `null` once a
    // page comes back short of `limit`, meaning there is nothing older left.
    nextCursor: out.length === limit ? out[out.length - 1]?.sentAt : null,
  });
});

/** Memories relevant to this specific chat — group-scoped memories pinned
 * to this exact group JID for a group chat, or the DM partner's own private
 * memories for a DM. This is deliberately the *room* view (what could be
 * said here), a different question from "everything about this person"
 * (`/api/people/:jid/memories` below). */
app.get("/api/chats/:chatId/memories", async (c) => {
  const db = getDb(sourceFrom(c));
  const chatId = c.req.param("chatId");
  const isGroup = (
    await db
      .select({ jid: chapterGroups.jid })
      .from(chapterGroups)
      .where(eq(chapterGroups.jid, chatId))
      .limit(1)
  ).length > 0;

  const rows = isGroup
    ? await db
        .select()
        .from(memories)
        .where(and(eq(memories.scope, "group"), eq(memories.scopeGroupJid, chatId)))
        .orderBy(desc(memories.observedAt))
    : await db
        .select()
        .from(memories)
        .where(and(eq(memories.scope, "private"), eq(memories.subjectJid, chatId)))
        .orderBy(desc(memories.observedAt));

  return c.json({ memories: rows.map(formatMemory) });
});

/** Every memory this database holds about one person, any scope — the full
 * "what does Anya actually know about them" view. This is an operator tool
 * with no asker capability context, so it deliberately shows everything
 * (including `organisers`/`internal`-scope rows a real chat turn would
 * often withhold) rather than reimplementing `scope/visible.ts`'s
 * asker-relative filtering — labelled by scope so the viewer's own user
 * always sees what tier of visibility they're looking at. */
app.get("/api/people/:jid/memories", async (c) => {
  const db = getDb(sourceFrom(c));
  const jid = c.req.param("jid");

  const [profile] = await db
    .select()
    .from(directoryProfiles)
    .where(eq(directoryProfiles.contactJid, jid))
    .limit(1);
  const [contact] = await db.select().from(contacts).where(eq(contacts.jid, jid)).limit(1);

  const rows = await db
    .select()
    .from(memories)
    .where(eq(memories.subjectJid, jid))
    .orderBy(desc(memories.observedAt));

  return c.json({
    jid,
    displayName: profile?.displayName ?? contact?.pushName ?? jid,
    bio: profile?.bio ?? null,
    socials: profile?.socials ?? {},
    memories: rows.map(formatMemory),
  });
});

function formatMemory(m: typeof memories.$inferSelect) {
  return {
    id: m.id,
    scope: m.scope,
    scopeGroupJid: m.scopeGroupJid,
    kind: m.kind,
    content: m.content,
    authoredByJid: m.authoredByJid,
    observedAt: m.observedAt,
    confidence: m.confidence,
    validTo: m.validTo,
    forgottenReason: m.forgottenReason,
  };
}

app.get("/api/automations", async (c) => {
  const db = getDb(sourceFrom(c));
  const rows = await db.select().from(automations).orderBy(desc(automations.createdAt));
  return c.json({ automations: rows });
});

/** Streams an attachment's real bytes — the only place this server reaches
 * out to R2. `?source=` still matters: the same attachment id could
 * theoretically exist in both databases with unrelated content. */
app.get("/api/attachments/:id/content", async (c) => {
  const db = getDb(sourceFrom(c));
  const id = c.req.param("id");
  const [row] = await db.select().from(attachments).where(eq(attachments.id, id)).limit(1);
  if (!row) throw new HttpError(404, "no attachment row with that id");

  const store = getAttachmentStore();
  if (!store) {
    throw new HttpError(
      501,
      "R2 isn't configured in viewer/.env (R2_ACCOUNT_ID etc.) — attachment metadata exists but content can't be fetched",
    );
  }
  const stored = await store.get(row.r2Key);
  if (!stored) throw new HttpError(404, "attachment metadata exists but the R2 object is gone (evicted?)");

  c.header("Content-Type", stored.contentType);
  c.header("Cache-Control", "private, max-age=3600");
  // Hono's `.body()` types want `Uint8Array<ArrayBuffer>` specifically (TS
  // 5.7+'s generic Uint8Array); Node's `Buffer` is typed over the broader
  // `ArrayBufferLike`, so a plain `Buffer` doesn't structurally match even
  // though it is one at runtime. A fresh view over the same bytes satisfies
  // the type without copying semantics that matter here.
  return c.body(new Uint8Array(stored.body));
});
