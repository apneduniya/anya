/**
 * ADR 0011 §5: the generalized write-confirmation gate. `pending_confirmations`
 * read/write plus the cheap-model classifier that decides whether a human's
 * reply confirmed, declined, or didn't clearly address a pending write
 * action. `db` and `clock` are parameters, not imports
 * (agents/conventions/typescript.md), matching `directory/reconcile.ts`.
 *
 * State machine, one row per attempt:
 *
 *   null (awaiting reply) ──[classifyReply: approved]──> "approved"
 *                          ──[classifyReply: declined]──> "declined"
 *                          ──[classifyReply: unclear]───> null (unchanged)
 *                          ──[expiresAt passed]─────────> "expired"
 *   "approved" ──[PermissionHandler uses it to unlock one tool call]──> "consumed"
 *
 * `turn.ts` drives the top half of this (classification, before a session
 * is constructed, against the human's new chat message). `permissions.ts`
 * drives the bottom half (consuming an approval to unlock exactly one write
 * tool call). Neither reaches into the other's half — `permissions.ts` never
 * classifies text, `turn.ts` never decides what "approved" unlocks.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.js";
import { pendingConfirmations } from "../db/schema.js";
import { callOpenAiClassifier } from "../lib/openai-classifier.js";
import type { Clock } from "../lib/time.js";
import type { Logger } from "../lib/logger.js";
import type { Jid } from "../transport/types.js";

export const CONFIRMATION_WINDOW_MS = 10 * 60_000;

export interface PendingConfirmation {
  readonly id: string;
  readonly contactJid: Jid;
  /** The chat this confirmation was raised in — see `pending_confirmations`'
   * own column doc. Every lookup is scoped to it, so an approval can only be
   * given in the conversation where the question was asked. */
  readonly chatId: Jid;
  readonly toolName: string;
  readonly description: string;
  readonly expiresAt: Date;
  /** When the question was raised. `handle-message.ts` counts the asker's
   * messages since this instant to decide whether an open confirmation should
   * still act as a trigger — "their next message is the answer" is a position in
   * the conversation, not a duration. */
  readonly createdAt: Date;
  /** The exact tool-call arguments this row was raised for. `permissions.ts`
   * compares a confirmed call's actual arguments against this before ever
   * allowing it through — an approval only ever covers the specific action
   * it was raised for, never "any call to this tool name." */
  readonly inputSnapshot: unknown;
}

/**
 * The row still awaiting a reply for this contact *in this chat*, if any and
 * if unexpired — what `turn.ts` classifies the human's new message against.
 * An expired-but-not-yet-marked row is resolved as `"expired"` here and
 * treated as "none," so it never lingers looking open just because nothing
 * polled it sooner.
 */
export async function loadOpenConfirmation(
  db: Db,
  clock: Clock,
  contactJid: Jid,
  chatId: Jid,
): Promise<PendingConfirmation | null> {
  const row = await db.query.pendingConfirmations.findFirst({
    where: and(
      eq(pendingConfirmations.contactJid, contactJid),
      eq(pendingConfirmations.chatId, chatId),
      isNull(pendingConfirmations.resolvedAt),
    ),
    orderBy: [desc(pendingConfirmations.createdAt)],
  });
  if (!row) return null;
  if (row.expiresAt.getTime() <= clock().getTime()) {
    await resolveConfirmation(db, clock, row.id, "expired");
    return null;
  }
  return toPendingConfirmation(row);
}

/**
 * An `"approved"`-and-not-yet-consumed row for this contact, this chat, and
 * this exact tool, if any and if unexpired — what `permissions.ts` checks
 * before letting a write tool call through. Filtering by `toolName` here (not
 * just "any approved row") means an approval for one action can never be
 * spent unlocking a different one; filtering by `chatId` means it can never
 * be spent in a different conversation from the one it was given in.
 */
export async function loadApprovedConfirmation(
  db: Db,
  clock: Clock,
  contactJid: Jid,
  chatId: Jid,
  toolName: string,
): Promise<PendingConfirmation | null> {
  const row = await db.query.pendingConfirmations.findFirst({
    where: and(
      eq(pendingConfirmations.contactJid, contactJid),
      eq(pendingConfirmations.chatId, chatId),
      eq(pendingConfirmations.toolName, toolName),
      eq(pendingConfirmations.resolvedAs, "approved"),
    ),
    orderBy: [desc(pendingConfirmations.createdAt)],
  });
  if (!row) return null;
  if (row.expiresAt.getTime() <= clock().getTime()) {
    await resolveConfirmation(db, clock, row.id, "expired");
    return null;
  }
  return toPendingConfirmation(row);
}

function toPendingConfirmation(row: {
  id: string;
  contactJid: string;
  chatId: string;
  toolName: string;
  description: string;
  expiresAt: Date;
  createdAt: Date;
  inputSnapshot: unknown;
}): PendingConfirmation {
  return {
    id: row.id,
    contactJid: row.contactJid as Jid,
    chatId: row.chatId as Jid,
    toolName: row.toolName,
    description: row.description,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    inputSnapshot: row.inputSnapshot,
  };
}

/**
 * Supersedes any still-open (unresolved) row for this contact *in this chat*
 * (marked `"expired"`, not deleted — ADR 0011 §5.3: one pending confirmation
 * per contact at a time, auditable rather than silently dropped) and inserts
 * a new one, awaiting a reply. Scoped per chat rather than per contact so a
 * write attempt in a group can't silently cancel one the same person is
 * midway through answering in their DM.
 */
export async function createPendingConfirmation(
  db: Db,
  clock: Clock,
  args: {
    contactJid: Jid;
    chatId: Jid;
    toolName: string;
    description: string;
    inputSnapshot: unknown;
  },
): Promise<void> {
  const now = clock();
  await db.transaction(async (tx) => {
    await tx
      .update(pendingConfirmations)
      .set({ resolvedAt: now, resolvedAs: "expired" })
      .where(
        and(
          eq(pendingConfirmations.contactJid, args.contactJid),
          eq(pendingConfirmations.chatId, args.chatId),
          isNull(pendingConfirmations.resolvedAt),
        ),
      );
    await tx.insert(pendingConfirmations).values({
      contactJid: args.contactJid,
      chatId: args.chatId,
      toolName: args.toolName,
      description: args.description,
      inputSnapshot: args.inputSnapshot,
      expiresAt: new Date(now.getTime() + CONFIRMATION_WINDOW_MS),
    });
  });
}

/**
 * Moves one row to a terminal state, and reports whether *this* call is the
 * one that did it.
 *
 * The predicate is not decoration. Every caller here reads a row, awaits
 * something (a classifier round trip, a `PermissionRequest`), then writes —
 * and `handle-message.ts` dispatches each inbound message as its own detached
 * async body, so two messages from the same person can be in flight at once.
 * With an unguarded `WHERE id = $1`, two handlers could both resolve the same
 * open row (a late "declined" silently overwriting a real "approved"), and —
 * worse — two permission handlers could both consume the same approval, so
 * one human "yes" performed two real writes. Guarding on the state the caller
 * *believed* the row was in turns both races into "second writer loses", which
 * is the behaviour `permissions.ts`'s own contract already claims to have.
 */
export async function resolveConfirmation(
  db: Db,
  clock: Clock,
  id: string,
  resolvedAs: "approved" | "declined" | "expired" | "consumed",
): Promise<boolean> {
  // "consumed" is the only transition that starts from an already-resolved
  // row ("approved"); every other one starts from a still-open row.
  const expectedPriorState =
    resolvedAs === "consumed"
      ? eq(pendingConfirmations.resolvedAs, "approved")
      : isNull(pendingConfirmations.resolvedAt);

  const updated = await db
    .update(pendingConfirmations)
    .set({ resolvedAt: clock(), resolvedAs })
    .where(and(eq(pendingConfirmations.id, id), expectedPriorState))
    .returning({ id: pendingConfirmations.id });

  return updated.length > 0;
}

// ── Classifier ───────────────────────────────────────────────────────────────

export type ConfirmationClassification = "approved" | "declined" | "unclear";

const classificationSchema = z.object({
  classification: z.enum(["approved", "declined", "unclear"]),
});

const SYSTEM_PROMPT = `A WhatsApp assistant asked a person to confirm a specific action before \
doing it. You are given the exact action description that was stated to them, and their reply. \
Classify their reply as "approved" (a clear yes/go-ahead), "declined" (a clear no), or "unclear" \
(anything that doesn't clearly do either — a question, an unrelated message, silence-shaped text, \
a "maybe"). When genuinely ambiguous, prefer "unclear" over guessing "approved" — a missed \
confirmation just means asking again; a wrongly-assumed confirmation lets an unconfirmed write \
action through.`;

export interface ConfirmationClassifierConfig {
  readonly apiKey: string;
  readonly model: string;
}

/**
 * One call per reply, via OpenAI (`gpt-4.1-mini` by default — see
 * `classifier-readiness.ts`'s header for why this vendor and model). Same
 * fail-safe-on-any-doubt discipline as before the switch: any outcome other
 * than a clean, schema-matching parse is treated as "unclear," never guessed
 * toward "approved."
 */
export async function classifyReply(
  config: ConfirmationClassifierConfig,
  deps: { log: Logger },
  actionDescription: string,
  replyText: string,
): Promise<ConfirmationClassification> {
  let outcome;
  try {
    outcome = await callOpenAiClassifier(
      config,
      {
        systemPrompt: SYSTEM_PROMPT,
        userContent: { actionDescription, replyText },
        schema: classificationSchema,
        schemaName: "confirmation_classification",
        maxOutputTokens: 256,
      },
      { event: "classifyReply" },
    );
  } catch (cause) {
    // A classifier failure must never be treated as an approval — fail
    // safe to "unclear" rather than throwing and losing the pending
    // confirmation's chance to be resolved on a later, working attempt.
    deps.log.error(
      { err: cause },
      "agent: confirmation classifier call failed — treating as unclear",
    );
    return "unclear";
  }

  if (outcome.kind !== "ok") {
    deps.log.warn(
      { outcome: outcome.kind },
      "agent: confirmation classifier returned an unusable response — treating as unclear",
    );
    return "unclear";
  }

  return outcome.parsed.classification;
}

/** What `turn.ts` gets back from classifying a reply against an open
 * confirmation — the classification alone was not enough. When it resolves
 * to `"approved"`, the model still has to compose the actual tool call in
 * this same turn, from scratch (ADR 0011 §1 — sessions are never resumed),
 * and it has no reliable way to recall the exact free-text arguments (e.g.
 * `create_automation`'s `instructions`) it used the first time — only its
 * own past chat reply, which is a paraphrase, not the literal value. Found
 * live, 2026-08-20: this reliably looped a real confirmation forever,
 * `permissions.ts`'s `inputsMatch` correctly rejecting a differently-worded
 * `instructions` on every single retry, with no way for the loop to
 * converge on its own. `toolName`/`inputSnapshot` are threaded back so
 * `turn.ts` can hand the model its own exact prior arguments to copy
 * verbatim instead of re-deriving them. */
export interface ConfirmationCheckResult {
  readonly classification: ConfirmationClassification;
  readonly toolName: string;
  readonly inputSnapshot: unknown;
}

/**
 * The top half of the state machine (see file header): if an open
 * confirmation exists for this sender, classify the new message against it
 * and resolve accordingly. Called by `turn.ts` before constructing a
 * session, so a retried write tool call within that session can find an
 * already-`"approved"` row. Does nothing (returns `null`) if there was
 * nothing open to classify against — the common case, most turns aren't a
 * reply to a pending confirmation.
 */
export async function checkPendingConfirmation(
  db: Db,
  clock: Clock,
  classifierConfig: ConfirmationClassifierConfig,
  deps: { log: Logger },
  contactJid: Jid,
  chatId: Jid,
  messageText: string,
): Promise<ConfirmationCheckResult | null> {
  const open = await loadOpenConfirmation(db, clock, contactJid, chatId);
  if (!open) return null;

  // Without a key the classifier can only ever answer "unclear" (an empty
  // bearer token 401s, and `classifyReply` fails safe), so a human's "yes"
  // would be silently discarded and `permissions.ts` would open yet another
  // confirmation — forever, with nothing in the logs naming the cause. Say
  // so once, loudly, at the moment it actually matters, rather than burning
  // a doomed API call per reply. `claude auth login` with no
  // ANTHROPIC_API_KEY is a supported deployment (see rocky/index.ts), so
  // this state is reachable on a perfectly healthy install — and this
  // classifier no longer even shares that credential (2026-08-15: switched
  // to OpenAI, see `classifier-readiness.ts`'s header).
  if (classifierConfig.apiKey.length === 0) {
    deps.log.error(
      { contactJid, chatId, toolName: open.toolName },
      "agent: a write confirmation is awaiting a reply but OPENAI_API_KEY is not set — " +
        "the confirmation classifier calls OpenAI directly (unlike the main session, " +
        "it has no claude-CLI fallback), so no reply can ever be classified and this write can " +
        "never be approved. Set OPENAI_API_KEY and restart.",
    );
    return {
      classification: "unclear",
      toolName: open.toolName,
      inputSnapshot: open.inputSnapshot,
    };
  }

  const classification = await classifyReply(
    classifierConfig,
    deps,
    open.description,
    messageText,
  );
  if (classification !== "unclear") {
    await resolveConfirmation(db, clock, open.id, classification);
    deps.log.info(
      { contactJid, chatId, toolName: open.toolName, classification },
      "agent: write-confirmation resolved by the human's reply",
    );
  }
  return {
    classification,
    toolName: open.toolName,
    inputSnapshot: open.inputSnapshot,
  };
}
