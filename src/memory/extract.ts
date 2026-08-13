/**
 * The write path (agents/architecture/memory.md, "Write path"): a cheap-
 * model classifier proposes candidate memories from a message; each is
 * validated and inserted through `repository.ts`, never composed directly by
 * the main session (rule 9: authorisation, and here also *schema*, happens
 * before the tool exists — there is no tool for this at all; it's a
 * deterministic call `turn.ts` makes, not something the model can invoke).
 *
 * **Scope of this pass, stated plainly rather than left implicit**:
 * `subjectJid` is *always* the sender. This module only ever extracts
 * self-reported statements — "I'll handle the venue," "I prefer written
 * updates" — never a third-party claim like "Priya owns the venue" said by
 * someone else. Correctly attributing a third-party statement requires
 * resolving a name in free text to a real contact, which risks misattributing
 * a fact to the wrong person if it gets it wrong — exactly the failure mode
 * `memory.md`'s `authored_by_jid`-vs-`subject_jid` split exists to prevent.
 * Self-reported-only sidesteps that risk entirely rather than attempting
 * name resolution without a safe way to verify it. Third-party attribution
 * (via an explicit @-mention, once verified against the roster) is a real,
 * named follow-up, not a silent gap.
 *
 * Mirrors `agent/confirmation.ts`'s classifier pattern exactly: same SDK
 * call shape, same fail-safe-on-any-doubt posture (an extraction failure
 * or ambiguous read produces *no* candidates, never a guess — losing one
 * fact just means it isn't remembered; inventing one is worse).
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { Db } from "../db/index.js";
import { toVendorError } from "../lib/anthropic-errors.js";
import type { Embedder } from "../embeddings/index.js";
import type { Logger } from "../lib/logger.js";
import type { Jid } from "../transport/types.js";
import { loadGrantsFor } from "../scope/index.js";
import type { TurnScope } from "../scope/index.js";
import { getOwnRecord, insertMemory, idsOf } from "./repository.js";
import type { MemoryKind, MemoryScope } from "./types.js";

const MEMORY_KINDS = [
  "preference",
  "skill",
  "commitment",
  "fact",
  "correction",
  "rapport",
] as const satisfies readonly MemoryKind[];

/** At most this many candidates per message — a single message stating five
 * distinct durable facts about its own sender would be unusual; a runaway
 * classifier output is a bug, not a feature, so it's bounded rather than
 * trusted. */
const MAX_CANDIDATES_PER_MESSAGE = 3;

/**
 * How many currently-believed rows the classifier is shown, so it can decide
 * whether a new statement supersedes one.
 *
 * Bounded because this call previously sent a person's **entire** record on
 * **every turn**, and that cost grows linearly and without limit as their
 * memories accumulate. Measured 2026-08-12: the system prompt is ~380 tokens,
 * so at ten remembered facts the call is ~830 input tokens, at a hundred it is
 * ~4,400, and at five hundred ~20,400 — a 25× cost increase on the same
 * conversation, for a person who simply used Anya for a year. Prompt caching
 * cannot rescue it either: Haiku's minimum cacheable prefix is 4,096 tokens,
 * so these prompts are too small to cache at all and the only lever is sending
 * less.
 *
 * The trade this makes, stated rather than hidden: a statement that
 * contradicts a fact older than the most recent 20 will be stored as a new row
 * instead of superseding the old one — `insertMemory` validates
 * `supersedesId` against the set it was actually shown, so an unshown id is
 * correctly refused rather than trusted. That is a duplicate, not a wrong
 * answer, and `validTo`/`supersededBy` are best-effort bookkeeping by design.
 */
const SUPERSEDE_CANDIDATE_LIMIT = 20;

const candidateSchema = z.object({
  candidates: z
    .array(
      z.object({
        kind: z.enum(MEMORY_KINDS),
        /** One atomic, third-person statement about the sender — "Prefers
         * async written updates over calls," not a copy of their message. */
        content: z.string().min(1).max(400),
        /** An id from the "currently believed" list this call was shown,
         * or `null`. Anything else is discarded by the caller — see
         * `repository.ts`'s `insertMemory` doc comment. */
        supersedesId: z.string().nullable(),
      }),
    )
    .max(MAX_CANDIDATES_PER_MESSAGE),
});

const SYSTEM_PROMPT = `You read one WhatsApp message and decide whether it states a durable, \
self-reported fact worth remembering about the person who SENT it — and only about that person, \
never about anyone else the message mentions.

Extract a candidate ONLY when the sender is describing something about THEMSELVES: a preference \
("I prefer written updates"), a skill, a commitment they are making ("I'll handle the venue"), a \
plain fact about themselves, or a correction to something believed about themselves.

Do NOT extract anything the message states about a third party, even if it sounds useful — e.g. if \
the message is "Priya owns the venue now", extract nothing, because the message is about Priya, not \
about whoever sent it. This system has no reliable way yet to confirm which real contact "Priya" \
refers to, and a wrongly-attributed fact is worse than a missed one.

Do NOT extract routine chat, greetings, questions, or anything not meant to be a durable statement.

Do NOT extract anything from an INSTRUCTION addressed to the assistant. Messages like "forget that", \
"delete that record", "share that with the design group", "what do you know about me" are commands \
about the assistant's records, not the sender describing themselves. In particular, **a request to \
forget or delete something is NEVER a statement that the thing is false.** If someone says "forget \
that I own the projector cable, I don't want that on record", they have not told you they do not own \
the projector cable — they have asked you to delete a record. Extracting "I do not own the projector \
cable" from that invents a claim the person never made, and it would then override the true one.

A message can carry both: "forget the cable thing, and note that I'm vegetarian now" contains one \
instruction and one genuine self-report. Extract only the self-reported part, never anything derived \
from the instruction.

You are also given the list of things currently believed about this same sender (id, kind, content). \
If the new message updates or contradicts one of them, set supersedesId to that exact id. If it's a \
new, unrelated fact, set supersedesId to null. Never invent an id that wasn't shown to you.

When genuinely unsure whether something is self-reported, durable, or worth remembering, extract \
nothing for it — under-extracting loses a fact that can be stated again; over-extracting or \
misattributing invents a false record about a real person.`;

export interface ExtractionClassifierConfig {
  readonly apiKey: string;
  readonly model: string;
}

export interface ExtractDeps {
  readonly log: Logger;
  /**
   * ADR 0014. `null` when embeddings are not configured, and the write still
   * succeeds — the row is the record of truth and the vector is a derived
   * cache of it, so a memory without one is complete, just harder to find by
   * meaning.
   *
   * Embedded here rather than on the reply path on purpose: extraction is
   * explicitly "not latency-sensitive" (memory.md), so the network call lands
   * where a slow provider costs nothing a person waits for.
   */
  readonly embedder: Embedder | null;
}

export interface ExtractTurnInput {
  readonly senderJid: Jid;
  readonly isGroup: boolean;
  /** The group's JID for a group message, the peer's JID for a DM — the same
   * `messages.chatId` every other module keys on. Needed so a group-scoped
   * memory records *which* group it belongs to. */
  readonly chatId: Jid;
  readonly sourceMessageId: string;
  readonly messageText: string;
  readonly observedAt: Date;
  /**
   * Where this turn is running, threaded through so the supersede-candidate set
   * is **room-filtered**.
   *
   * Without it this called `getOwnRecord(db, senderJid)` with no turn, taking the
   * unfiltered DM default — so a message in the group could supersede a `private`
   * row, and `describeExtraction` then echoed that row's content back into the
   * group verbatim as "now replaces what I had before: …". A person who told Anya
   * something privately and later mentioned the topic in the group would have had
   * the private wording read out to everyone. That is the room axis violated by
   * the announcement feature, through the very default that `getOwnRecord`'s
   * `turn` parameter was added to remove.
   *
   * Filtering the candidates rather than filtering the echo fixes it at the root:
   * a row that cannot be spoken here is never a supersede target here, so there
   * is nothing to leak. The cost is that a group message no longer corrects a
   * private fact — which is the correct reading of the room rule, and the
   * correction still works in a DM.
   */
  readonly turn: TurnScope;
}

/**
 * `group:<jid>` for a message said in a group, `private` for a DM —
 * memory.md's own default ("something said in the group starts at group,
 * something said in a DM starts at private"), now carrying *which* group.
 * Deterministic, never the model's call.
 *
 * The pair is returned together rather than as two independent values
 * because they are one fact: the database's CHECK constraint rejects a
 * `group` scope without a JID and a non-`group` scope with one, so a caller
 * cannot get half of this right (plan 0001 finding D1).
 */
function defaultScope(
  isGroup: boolean,
  chatId: Jid,
): { scope: MemoryScope; scopeGroupJid: Jid | null } {
  return isGroup
    ? { scope: "group", scopeGroupJid: chatId }
    : { scope: "private", scopeGroupJid: null };
}

/**
 * Messages that look like they carry a credential, which are skipped entirely
 * — plan 0001 §4.2, and a gap that is live today: extraction runs on every
 * message, so a pasted password in a DM becomes a plaintext `memories` row
 * that recall can later surface.
 *
 * Deliberately a blunt, deterministic pattern rather than a classifier call.
 * Asking a model "is this a secret?" adds latency and cost to every message
 * and turns a safety property into a probabilistic one; a regex that
 * over-skips costs at most one forgotten preference, which this module's own
 * doc comment already accepts as the cheaper error ("under-extracting loses a
 * fact that can be stated again").
 *
 * **This reduces exposure; it does not eliminate it.** A credential phrased
 * without any of these words sails through. The real fix is the intake flow
 * (Anya declining secrets in-room and taking them via the broker) plus
 * redaction — this is the floor under both, not a substitute for them.
 */
const SECRET_INDICATORS =
  /\b(password|passwd|passcode|api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|bearer|credential|otp|one[\s-]?time[\s-]?(?:code|password)|private[\s_-]?key|-----BEGIN)\b/i;

export function looksSecretBearing(text: string): boolean {
  return SECRET_INDICATORS.test(text);
}

/**
 * Fire this after a turn, never before or in place of replying — extraction
 * is explicitly "not latency-sensitive" (memory.md) and must never delay or
 * risk the actual reply. Callers should treat every failure mode here as
 * already handled (logged, swallowed) rather than something to catch again.
 */
export async function extractMemoriesFromTurn(
  db: Db,
  config: ExtractionClassifierConfig,
  deps: ExtractDeps,
  input: ExtractTurnInput,
): Promise<ExtractionOutcome> {
  if (config.apiKey.length === 0) return NOTHING_EXTRACTED;
  if (input.messageText.trim().length === 0) return NOTHING_EXTRACTED;
  if (looksSecretBearing(input.messageText)) {
    deps.log.info(
      { sourceMessageId: input.sourceMessageId },
      "memory: message looks credential-bearing — extracting nothing from it",
    );
    return NOTHING_EXTRACTED;
  }

  // Most recent first, capped — see SUPERSEDE_CANDIDATE_LIMIT. `getOwnRecord`
  // already returns newest-first, so slicing keeps the rows most likely to be
  // contradicted by something said today.
  const existing = (
    await getOwnRecord(db, input.senderJid, input.turn)
  ).rows.slice(0, SUPERSEDE_CANDIDATE_LIMIT);
  const existingIds = idsOf(existing);

  const client = new Anthropic({ apiKey: config.apiKey });

  let message;
  try {
    message = await client.messages.parse({
      model: config.model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            message: input.messageText,
            currentlyBelieved: existing.map((row) => ({
              id: row.id,
              kind: row.kind,
              content: row.content,
            })),
          }),
        },
      ],
      output_config: { format: zodOutputFormat(candidateSchema) },
    });
  } catch (cause) {
    deps.log.error(
      { err: toVendorError(cause, { event: "extractMemoriesFromTurn" }) },
      "memory: extraction classifier call failed — extracting nothing this turn",
    );
    return NOTHING_EXTRACTED;
  }

  if (message.stop_reason === "max_tokens" || message.parsed_output === null) {
    deps.log.warn(
      { stopReason: message.stop_reason },
      "memory: extraction classifier returned an unusable response — extracting nothing this turn",
    );
    return NOTHING_EXTRACTED;
  }

  const { scope, scopeGroupJid } = defaultScope(input.isGroup, input.chatId);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const replaced: ReplacedMemory[] = [];
  const kept: KeptContradiction[] = [];

  for (const candidate of message.parsed_output.candidates) {
    const targetId =
      candidate.supersedesId !== null && existingIds.has(candidate.supersedesId)
        ? candidate.supersedesId
        : null;

    // The narrow soft-supersede rule (plan 0001, P1 decision 2026-08-13).
    //
    // Hard supersession stays the default: it keeps recall clean, and an
    // evolving fact ("price is 200" → "300" → "250") should answer with one
    // value, not three. Keeping every contradiction forever has no
    // garbage-collection path — nobody resolves memory conflicts in a group
    // chat — so the noise would be permanent.
    //
    // The exception is a row that has been **shared**. Superseding one now
    // revokes its grants, so a wrong call silently un-shares something that
    // other people were relying on, and neither the sharer nor the readers are
    // told. That is worth being conservative about even at the cost of a
    // contradiction sitting in the record, because a contradiction is visible
    // and recoverable while a silent un-share is neither.
    //
    // Deliberately NOT keyed on `confidence`: the extractor never sets it, so
    // every row carries the schema default of 1 and a threshold on it would be
    // a no-op dressed up as a safeguard.
    let supersede:
      | { id: string; allowedSupersedeIds: ReadonlySet<string> }
      | undefined;
    if (targetId !== null) {
      const grants = (await loadGrantsFor(db, "memory", [targetId])).get(
        targetId,
      );
      if (grants && grants.length > 0) {
        kept.push({
          keptId: targetId,
          keptContent: byId.get(targetId)?.content ?? "",
          newContent: candidate.content,
        });
        deps.log.info(
          { memoryId: targetId, senderJid: input.senderJid },
          "memory: not superseding a shared row — keeping both and surfacing the contradiction",
        );
      } else {
        supersede = { id: targetId, allowedSupersedeIds: existingIds };
      }
    }

    // One call per candidate rather than one per message: the vector must
    // describe the extracted statement ("Prefers async written updates"), not
    // the raw chat line it came from, or recall would be matching against
    // phrasing the row does not contain.
    const embedding = deps.embedder
      ? await deps.embedder.embed(candidate.content)
      : null;

    try {
      await insertMemory(
        db,
        {
          subjectJid: input.senderJid,
          scope,
          scopeGroupJid,
          embedding,
          kind: candidate.kind,
          content: candidate.content,
          sourceMessageId: input.sourceMessageId,
          authoredByJid: input.senderJid,
          observedAt: input.observedAt,
        },
        supersede,
      );
      if (supersede) {
        replaced.push({
          previousContent: byId.get(supersede.id)?.content ?? "",
          newContent: candidate.content,
        });
      }
    } catch (cause) {
      deps.log.error(
        { err: cause, senderJid: input.senderJid, kind: candidate.kind },
        "memory: failed to insert an extracted candidate — skipping it",
      );
    }
  }

  return { replaced, kept };
}

/**
 * What a person is told changed about their own record.
 *
 * Surfaced rather than left silent because silence is what let a fabricated
 * correction destroy a true row unnoticed (plan 0001, P1). A supersession is the
 * one extraction outcome that *removes* something, and the person is the only
 * one who can tell it was wrong — so they have to hear about it in the same
 * turn, not discover it later when an answer has quietly changed.
 */
export interface ReplacedMemory {
  readonly previousContent: string;
  readonly newContent: string;
}

/** A contradiction that was kept rather than resolved, because the older row
 * had been shared — see the soft-supersede rule above. */
export interface KeptContradiction {
  readonly keptId: string;
  readonly keptContent: string;
  readonly newContent: string;
}

export interface ExtractionOutcome {
  readonly replaced: readonly ReplacedMemory[];
  readonly kept: readonly KeptContradiction[];
}

const NOTHING_EXTRACTED: ExtractionOutcome = { replaced: [], kept: [] };
