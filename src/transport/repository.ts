/**
 * Persistence for inbound messages. Lives at the `transport/` root, not inside
 * `zaileys/`, so a future `baileys`-direct adapter (ADR 0002's named fallback)
 * reuses this exact path rather than duplicating it — this file knows nothing
 * about zaileys.
 *
 * `db` and `clock` are parameters, not imports (agents/conventions/typescript.md:
 * "dependencies are parameters, not imports"), which is what makes this testable
 * with a fixed clock and a disposable test database, no vendor and no live
 * process involved.
 */
import { and, desc, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import { contacts, messages } from "../db/schema.js";
import type { Db } from "../db/index.js";
import type { Clock } from "../lib/time.js";
import type { InboundMessage, InboundMessageKey, Jid, MessageKind } from "./types.js";

/**
 * The `contacts` row Anya's own messages are attributed to.
 *
 * A synthetic JID rather than the bot's real one, for two reasons. The
 * `WhatsAppTransport` port exposes no "who am I" accessor, and inventing one
 * would mean guessing at a vendor API rather than verifying it (AGENTS.md:
 * do not invent platform facts). And her real JID is the dedicated SIM's
 * phone number, which nothing here has any reason to store — `messages.senderJid`
 * needs a stable identity for the foreign key, not a contactable address.
 *
 * Structurally a valid JID so it survives `toJid` and reads naturally
 * wherever a JID is expected. It never appears as an *inbound* sender, so it
 * can never pick up a role grant or affect access resolution.
 */
export const ANYA_CONTACT_JID = "anya@s.whatsapp.net" as Jid;

/**
 * Strips text-bearing keys from a raw vendor payload before it is archived, so
 * `messages.rawPayload` preserves audit value (flags, ids, device info,
 * timestamps) without ever duplicating message content — the concrete
 * implementation of the metadata-only retention decision recorded in
 * src/db/schema.ts's header comment on `messages`.
 *
 * Deliberately generic rather than a fixed key list per message kind: strips any
 * top-level `text` or `body` key if present, which covers every kind
 * `normalise.ts` currently produces. Returns `null` for anything that isn't a
 * plain object, so a malformed raw payload degrades to "nothing archived" rather
 * than throwing during persistence.
 */
export function sanitiseRawPayload(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { text: _text, body: _body, ...rest } = raw as Record<string, unknown>;
  return rest;
}

/**
 * Persists one inbound message: upserts the sender's contact row, then inserts
 * the message, both in one transaction so a crash between the two leaves
 * neither half (the FK from `messages.senderJid` to `contacts.jid` would reject
 * an insert for an unseen sender otherwise).
 *
 * Idempotent against redelivery: `ON CONFLICT (chat_id, provider_message_id) DO
 * NOTHING` makes a repeated call for the same message a no-op, not a duplicate
 * row — this is what an offline-queue redelivery after a reconnect relies on.
 *
 * The contact upsert touches ONLY `pushName` and `lastSeenAt` — never `role` or
 * `waAdmin`. Those belong to `identity/` (phase 3); a naive "update everything"
 * upsert would silently reset a promoted core/organiser role back to the
 * `"member"` default on every single message once identity/ exists.
 */
/**
 * Returns the inserted row's internal id — `null` when `onConflictDoNothing`
 * skipped the insert (a redelivered message this chat already has). `null`
 * is not an error case: `agent/memory/`'s extraction write path (`turn.ts`)
 * treats it as "nothing new to extract from," since re-running extraction on
 * a redelivered duplicate would risk double-counting or re-superseding a
 * fact that was already recorded the first time this message arrived.
 */
export async function recordInboundMessage(
  db: Db,
  clock: Clock,
  message: InboundMessage,
  sourceVendor: string,
): Promise<string | null> {
  const now = clock();

  return await db.transaction(async (tx) => {
    await tx
      .insert(contacts)
      .values({
        jid: message.senderJid,
        pushName: message.senderName,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: contacts.jid,
        set: {
          // `coalesce`, not a plain assignment. `senderName` is nullable (the
          // vendor doesn't always supply a push name), so writing it straight
          // through meant one nameless message permanently erased a name we
          // already knew. That is not merely cosmetic: `agent/history.ts`
          // falls back to the sender's JID when it has no name, and a
          // WhatsApp JID *is* the person's phone number — so a single null
          // put a community member's phone number into every model prompt for
          // that chat from then on (AGENTS.md: "do not put community members'
          // personal data into artifacts").
          pushName: sql`coalesce(excluded.push_name, ${contacts.pushName})`,
          lastSeenAt: now,
        },
      });

    const [inserted] = await tx
      .insert(messages)
      .values({
        chatId: message.chatId,
        senderJid: message.senderJid,
        isGroup: message.isGroup,
        body: message.text ?? "",
        kind: message.kind,
        sentAt: message.sentAt,
        providerMessageId: message.id,
        // The vendor-agnostic port already computed this for read receipts —
        // same shape (`{remoteJid, id, participant}`), captured from the same
        // live event, at the same point in time. Reused here rather than
        // re-derived, because it cannot be re-derived later: the raw payload
        // this codebase persists is redacted (`sanitiseRawPayload`, right
        // below), not a reconstructable WAMessage.
        quoteKey: message.readReceiptKey,
        sourceVendor,
        rawPayload: sanitiseRawPayload(message.raw),
      })
      .onConflictDoNothing({
        target: [messages.chatId, messages.providerMessageId],
      })
      .returning({ id: messages.id });

    return inserted?.id ?? null;
  });
}

/**
 * Persists a message Anya sent, so `agent/history.ts` can show a conversation
 * rather than a monologue.
 *
 * `messages` was previously written from the inbound path only — the zaileys
 * adapter drops `isFromMe` before normalising, and `send`/`sendSticker`
 * persisted nothing — so a block labelled "Recent messages in this chat"
 * contained one side of it. The model read a run of unanswered questions,
 * which is exactly the shape that makes it re-query, re-order an answer it
 * already gave, or apologise for not having replied.
 *
 * Best-effort by design: a failure here must never turn a reply that was
 * actually delivered into a failed turn, so callers log and continue. The
 * cost of losing a row is one turn of slightly worse context.
 */
export async function recordOutboundMessage(
  db: Db,
  clock: Clock,
  args: {
    chatId: Jid;
    isGroup: boolean;
    body: string;
    kind: MessageKind;
    providerMessageId: string | null;
    sourceVendor: string;
  },
): Promise<void> {
  const now = clock();

  await db.transaction(async (tx) => {
    await tx
      .insert(contacts)
      .values({
        jid: ANYA_CONTACT_JID,
        pushName: "Anya",
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: contacts.jid,
        set: { lastSeenAt: now },
      });

    await tx
      .insert(messages)
      .values({
        chatId: args.chatId,
        senderJid: ANYA_CONTACT_JID,
        isGroup: args.isGroup,
        body: args.body,
        kind: args.kind,
        sentAt: now,
        providerMessageId: args.providerMessageId,
        // No `participant`: Anya is always the author, and baileys resolves
        // `fromMe: true` to its own live connected identity regardless of
        // what `participant` says — passing one here would be inert at best.
        // `null` altogether when there is no real id to key off (a send whose
        // vendor returned none), matching `providerMessageId`'s own
        // nullability for exactly the same reason.
        quoteKey:
          args.providerMessageId !== null
            ? { remoteJid: args.chatId, id: args.providerMessageId, participant: null }
            : null,
        sourceVendor: args.sourceVendor,
        rawPayload: null,
      })
      .onConflictDoNothing({
        target: [messages.chatId, messages.providerMessageId],
      });
  });
}

/**
 * The run of messages Anya sent most recently in this chat — everything she said
 * after the last message from anyone else.
 *
 * "Her previous turn" defined structurally rather than by a timestamp window: a
 * turn is text plus, often, a sticker, and both must go together or a retraction
 * leaves the sticker sitting there pointing at a message that no longer exists.
 * Anything older than the last human message is a *previous* exchange and is
 * deliberately out of reach — retraction is for what she just said, not a way to
 * sweep a conversation.
 *
 * Capped, because a bug or an unusual burst should not turn one marker into a
 * mass deletion. Rows without a `providerMessageId` are excluded: there is no
 * key to delete them with, and including them would make the caller's success
 * count wrong.
 */
export async function loadLastOutboundRun(
  db: Db,
  clock: Clock,
  chatId: Jid,
  limit = 5,
  maxAgeMs = 60 * 60_000,
): Promise<readonly { id: string; providerMessageId: string }[]> {
  const recent = await db
    .select({
      id: messages.id,
      senderJid: messages.senderJid,
      providerMessageId: messages.providerMessageId,
      retractedAt: messages.retractedAt,
      createdAt: messages.createdAt,
    })
    .from(messages)
    // Ordered by `createdAt`, our own insertion order, NOT by `sentAt`.
    //
    // `sentAt` is WhatsApp's timestamp for inbound rows and our clock for
    // outbound ones, so the two are not comparable: a delayed delivery or a
    // skewed device clock puts an inbound message *below* replies that came
    // after it. The boundary walk below then never meets a human message, and
    // the run keeps going backwards through older turns. Caught by the first
    // end-to-end retraction test, which deleted five messages instead of one —
    // in production that is Anya sweeping an earlier conversation because a
    // phone's clock was wrong.
    //
    // Insertion order cannot drift that way: it is the order this process
    // actually observed the conversation in, which is the order that matters for
    // "what did she just say".
    .where(eq(messages.chatId, chatId))
    .orderBy(desc(messages.createdAt))
    // Room to skip the human messages sitting above her run — the current one
    // at minimum, and whatever else was said while she was composing.
    .limit(limit + 10);

  // A second, independent bound on blast radius. The structural boundary above
  // is the real rule; this is what holds if that rule is ever wrong again.
  // Retraction is for something just said — an hour is already generous, and
  // WhatsApp would refuse the unsend long before this matters.
  const cutoff = clock().getTime() - maxAgeMs;

  // Walk back to Anya's most recent *contiguous* run, skipping whatever humans
  // said after it — including the message being handled right now, which is
  // already recorded by the time this runs. An earlier version stopped at the
  // first non-Anya row and therefore always found nothing, since that row is
  // invariably the request to retract.
  //
  // Once inside her run, the next human message ends it. Everything before that
  // belongs to an earlier exchange and is deliberately out of reach: this is for
  // what she just said, not a way to sweep a conversation.
  const run: { id: string; providerMessageId: string }[] = [];
  let insideRun = false;
  for (const row of recent) {
    if (row.createdAt.getTime() < cutoff) break;
    const isHers = row.senderJid === ANYA_CONTACT_JID;
    if (!isHers) {
      if (insideRun) break;
      continue;
    }
    insideRun = true;
    if (row.retractedAt !== null) continue;
    if (row.providerMessageId === null) continue;
    run.push({ id: row.id, providerMessageId: row.providerMessageId });
    if (run.length === limit) break;
  }
  return run;
}

/**
 * Looks up the internal `messages` row a `(chatId, providerMessageId)` pair
 * identifies — plan 0006 D8's correlation step, turning an inbound WhatsApp
 * delete event into the row it targets. Backed directly by
 * `messages_chat_provider_key`, the same composite-unique index
 * `recordInboundMessage`'s own `onConflictDoNothing` already relies on, so
 * this can never return more than one row.
 *
 * Returns `null` for a delete of a message this deployment never recorded
 * (predates it, or arrived with no resolvable `providerMessageId` at the
 * time) — an ordinary, expected case, never an error.
 */
export async function findMessageByProviderId(
  db: Db,
  chatId: Jid,
  providerMessageId: string,
): Promise<{ readonly id: string; readonly senderJid: Jid } | null> {
  const [row] = await db
    .select({ id: messages.id, senderJid: messages.senderJid })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.providerMessageId, providerMessageId)))
    .limit(1);
  return row ? { id: row.id, senderJid: row.senderJid as Jid } : null;
}

/**
 * Marks rows as retracted. The `body` is left untouched — see
 * `messages.retractedAt` on why the record has to outlive the message.
 */
export async function markRetracted(
  db: Db,
  clock: Clock,
  ids: readonly string[],
  reason: string,
): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(messages)
    .set({ retractedAt: clock(), retractedReason: reason })
    .where(inArray(messages.id, [...ids]));
}

/**
 * Overwrites a message row's `body` after the fact — the one deliberate
 * exception to "the archive captures what was actually said, unchanged"
 * (plan 0005 Phase 8, voice-note transcription). A `ptt` voice note is
 * recorded with an empty `body` by `recordInboundMessage` (it carries no
 * `InboundMessage.text` of its own), and its real content is only known once
 * `turn.ts` has lazily transcribed it — the same "never processed until the
 * trigger gate says so" timing `InboundImage.download()` already follows.
 * This closes that gap for the archive: once a transcript exists, later
 * `recall` reads and `agent/history.ts`'s recent-history recall
 * see the real words, not the placeholder `"[sent an audio message]"`
 * rendering that would otherwise persist forever for a message nobody
 * addressed her about at the time.
 *
 * Treated exactly like typed text from here on — same archival posture, same
 * absence of any special redaction — per plan 0001 §4.2's 2026-08-13
 * reversal of the credential-extraction guard: text pasted in a group is
 * already archived verbatim with no special secret handling, so giving a
 * transcribed voice note *more* protection than typed text would would be
 * an inconsistency, not a safeguard.
 */
export async function updateMessageBody(db: Db, messageId: string, body: string): Promise<void> {
  await db.update(messages).set({ body }).where(eq(messages.id, messageId));
}

/**
 * How many messages this person has sent in this chat since a given moment.
 *
 * Used to decide whether an open write-confirmation should still act as a
 * trigger. `loadOpenConfirmation` matches any unresolved row, and the classifier
 * returns early on "unclear" without resolving one — so without this, the *first*
 * ambiguous reply turned the confirmation into a standing trigger: every later
 * message from that sender opened a full session, skipping the trigger pipeline
 * entirely (no cooldown, no volume cap, no mention needed) in a group, and paying
 * a classifier call each time. Worse, it self-renewed, because a retried write
 * opens a fresh row with a new expiry.
 *
 * Counting is the fix rather than a timeout, because the intent was always "their
 * *next* message is the answer" — which is a position in the conversation, not a
 * duration.
 */
export async function countMessagesSince(
  db: Db,
  chatId: Jid,
  senderJid: Jid,
  since: Date,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.chatId, chatId),
        eq(messages.senderJid, senderJid),
        gt(messages.createdAt, since),
      ),
    );
  return row?.count ?? 0;
}

/**
 * Whether this chat's most recent message (other than the one just recorded)
 * was Anya replying to `senderJid`, within `since`, with nobody else having
 * spoken since — the free, DB-backed signal behind
 * `agent/triggers.ts`'s `createSameSenderContinuationRule`: "Anya's last
 * action in this chat was replying to this exact person, and this is them
 * continuing that exchange," as opposed to a fresh, unprompted interjection.
 *
 * Ordered by `createdAt` (this process's own insertion order), **not**
 * `sentAt` — same reasoning as `loadLastOutboundRun`'s own header comment
 * just above: `sentAt` is WhatsApp's vendor timestamp for an inbound row but
 * this process's own clock for an outbound one, so the two aren't
 * comparable, and a delayed delivery or skewed device clock can reorder
 * them. Insertion order can't drift that way — it's the order this process
 * actually observed the conversation in, which is exactly the order "did
 * Anya just reply to this person" needs.
 *
 * `excludeMessageIds` must be **every** id `recordInboundMessage` returned
 * for this turn. By the time trigger evaluation runs, the current message is
 * already the most recent row in `messages` for this chat — a query for "the
 * last message here" without excluding it would always see the current
 * message itself (never Anya) as most recent, and this would silently never
 * fire. An empty list (a deduplicated redelivery, `recordInboundMessage`
 * finding no fresh row to return an id for) has nothing to exclude, so this
 * declines outright rather than risk exactly that silent-never-fire failure
 * mode.
 *
 * A list rather than one id (fixed 2026-08-19, code review — CONFIRMED bug,
 * not a theoretical one): message batching records one row per raw bubble and
 * runs a single turn for the whole burst, so "this message" is genuinely N
 * rows. Excluding only the last of them left the *first* bubble — the same
 * human's own row — as the most recent match, so `last.senderJid !==
 * ANYA_CONTACT_JID` short-circuited and this returned `false` for **every**
 * multi-bubble follow-up, making the rule structurally dead in exactly the
 * rapid-fire case batching exists to serve.
 *
 * **Excludes an automation's own proactive post** (found in code review —
 * `tools/automations/output-server.ts`'s `post_to_group` calls this same
 * `recordOutboundMessage`, into this same table, with no field distinguishing
 * it from a real conversational reply except `sourceVendor: "automation"`).
 * Without this check, a scheduled automation firing into a group shortly
 * after some unrelated person's ordinary message would be read as "Anya just
 * replied to that person" — it did not; it spoke unprompted, on its own
 * schedule, about whatever the automation reports — and that person's next
 * unaddressed message would then bypass the shared cooldown believing it was
 * continuing a conversation that never happened. A real reply's `sourceVendor`
 * is whichever transport actually sent it (`"zaileys"`, `"mock"`, and any
 * future adapter — ADR 0002's named `baileys` fallback included) — a
 * blocklist on `"automation"` specifically, not an allowlist of known
 * transports, so a new transport adapter needs no change here. If a future
 * proactive-posting mechanism is added beyond `tools/automations/` (e.g. the
 * still-unbuilt `src/rules/`), it must tag its own outbound rows distinctly
 * and be excluded here the same way.
 */
export async function isContinuationOfAnyaReply(
  db: Db,
  chatId: Jid,
  senderJid: Jid,
  since: Date,
  excludeMessageIds: readonly string[],
): Promise<boolean> {
  if (excludeMessageIds.length === 0) return false;

  const recent = await db
    .select({
      senderJid: messages.senderJid,
      createdAt: messages.createdAt,
      sourceVendor: messages.sourceVendor,
    })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), notInArray(messages.id, [...excludeMessageIds])))
    .orderBy(desc(messages.createdAt))
    .limit(2);

  const [last, secondLast] = recent;
  if (last === undefined || secondLast === undefined) return false;
  if (last.senderJid !== ANYA_CONTACT_JID) return false;
  if (last.sourceVendor === "automation") return false;
  if (last.createdAt.getTime() < since.getTime()) return false;
  return secondLast.senderJid === senderJid;
}

/**
 * Answers "who actually said this, and what did they actually say" for a
 * resolved reply-quote's target — plan 0007 scenario 19, a real forgery
 * path found in review. `RepliedToMessage.isFromMe`/`.text` are the
 * *wire's own claim*: when the resolving transport's message store misses
 * (the common case for this deployment — zaileys' `createClient` configures
 * none), both fields resolve straight from the quoting message's own
 * `contextInfo`, which the sender fully controls. Trusting them directly
 * would let anyone forge "Anya said X" with no @mention and no command —
 * exactly the authentication `agent/triggers.ts`'s `createReplyToAnyaRule`
 * needs for that trigger.
 *
 * The fix is to stop trusting the claim and check it: `quoteKey` is the
 * *quoted message's own* real, vendor-neutral key — the id the sender is
 * claiming to quote, not the sender's claim about who wrote it. This looks
 * that id up against `messages.quoteKey`, which every row (inbound and
 * outbound alike) already carries from the point it was genuinely recorded
 * (see `recordInboundMessage`/`recordOutboundMessage` above), and answers
 * from that row's own `senderJid`/`body` instead — ground truth this
 * codebase itself wrote, not the wire's say-so.
 *
 * Scoped by the caller's own `chatId`, not `quoteKey.remoteJid` — the same
 * "always scope by the chat you're actually in" reasoning plan 0007 §4 row 4
 * already applies to outbound quoting, mirrored here for the inbound
 * direction: trusting a self-reported `remoteJid` would let a forged key
 * redirect the lookup at a message from a chat the current sender was never
 * part of.
 *
 * Returns `null` — not the wire's claim, not a guess — when no matching row
 * exists (a `quoteKey` this codebase never recorded, or one that predates
 * this column). Fail-closed on purpose: an unverifiable claim is treated as
 * "not a confirmed reply to Anya," never as "trust the wire instead," which
 * would silently reopen exactly the hole this function exists to close.
 */
export async function resolveGenuineReplyAuthorship(
  db: Db,
  chatId: Jid,
  quoteKey: InboundMessageKey,
): Promise<{ isFromMe: boolean; text: string | null } | null> {
  const [row] = await db
    .select({ senderJid: messages.senderJid, body: messages.body })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), sql`${messages.quoteKey} ->> 'id' = ${quoteKey.id}`))
    .limit(1);
  if (row === undefined) return null;
  return {
    isFromMe: row.senderJid === ANYA_CONTACT_JID,
    text: row.body.length > 0 ? row.body : null,
  };
}
