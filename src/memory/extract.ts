/**
 * The write path (agents/architecture/memory.md, "Write path"): a cheap-
 * model classifier proposes candidate memories from a message; each is
 * validated and inserted through `repository.ts`, never composed directly by
 * the main session (rule 9: authorisation, and here also *schema*, happens
 * before the tool exists — there is no tool for this at all; it's a
 * deterministic call `turn.ts` makes, not something the model can invoke).
 *
 * **Scope of this pass** (plan 0006 D4 — third-party extraction, gated):
 * `subjectJid` is the sender for a self-reported statement ("I'll handle the
 * venue"), or a named third party for a claim about someone else ("Priya
 * owns the venue now") — but ONLY when that name resolves to exactly one
 * real contact via `resolvePersonTargetByName`'s case-insensitive
 * exact-match-or-refuse rule, the same discipline `identity/roles-
 * repository.ts` and `scope/share.ts` already apply for the identical
 * reason (a loose match here misattributes a fact to the wrong real
 * person). The classifier only ever proposes a **name**; it never supplies
 * a JID or an id — identity resolution is deterministic code, never the
 * model's job, matching `scope/share.ts`'s own rule for share targets.
 * Ambiguous or unresolvable names are silently discarded, never guessed.
 * A third-party candidate's confidence is capped well below a self-report's
 * (see `THIRD_PARTY_CONFIDENCE_CEILING`) and it is never eligible to
 * supersede anything in this same pass — the "currently believed" set shown
 * to the classifier is about the sender, not about a third party, so there
 * is nothing valid for a third-party claim to correct. If the actual
 * subject later self-reports something that contradicts it, their own
 * self-report supersedes it exactly as any other correction would —
 * `getOwnRecord`'s candidate query is keyed on `subjectJid` alone, not
 * `authoredByJid`, so this already falls out of the existing mechanism with
 * no special case needed.
 *
 * Mirrors `agent/confirmation.ts`'s classifier pattern exactly: same call
 * shape (`callOpenAiClassifier`), same fail-safe-on-any-doubt posture (an
 * extraction failure or ambiguous read produces *no* candidates, never a
 * guess — losing one fact just means it isn't remembered; inventing one is
 * worse).
 */
import { z } from "zod";
import type { Db } from "../db/index.js";
import { callOpenAiClassifier } from "../lib/openai-classifier.js";
import type { Embedder } from "../embeddings/index.js";
import type { Logger } from "../lib/logger.js";
import type { Jid } from "../transport/types.js";
import { loadGrantsFor } from "../scope/index.js";
import type { TurnScope } from "../scope/index.js";
import { resolvePersonTargetByName } from "../identity/roles-repository.js";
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

/**
 * Plan 0006 D4/D2: no third-party-attributed claim may exceed this
 * confidence, even given an unambiguous roster match — composed as the
 * minimum of this ceiling and the classifier's own per-candidate score,
 * never an optimistic blend. Leaves clear headroom below the 1.0 a
 * self-report may reach, since a third-party claim carries uncertainty a
 * self-report doesn't: whether the sender understood correctly, and whether
 * the resolved name is really who they meant. A starting parameter, not a
 * value derived from measurement — worth revisiting once real third-party
 * rows exist to look at.
 */
const THIRD_PARTY_CONFIDENCE_CEILING = 0.7;

const candidateSchema = z.object({
  candidates: z
    .array(
      z.object({
        kind: z.enum(MEMORY_KINDS),
        /** One atomic, third-person statement about the subject — "Prefers
         * async written updates over calls," not a copy of the message. */
        content: z.string().min(1).max(400),
        /**
         * `null` for a self-reported statement (the default, and the only
         * mode this ever had before plan 0006 D4). Non-null names who a
         * THIRD-PARTY claim is about, exactly as said — never a JID, never
         * an id, never invented. The caller independently resolves this
         * name against the roster and discards the candidate entirely on
         * anything but exactly one match; the model's job stops at
         * proposing the name.
         */
        subjectName: z.string().nullable(),
        /** An id from the "currently believed" list this call was shown,
         * or `null`. Anything else is discarded by the caller — see
         * `repository.ts`'s `insertMemory` doc comment. Must be `null` for
         * a third-party candidate (`subjectName !== null`): the
         * "currently believed" list shown is about the SENDER, never about
         * a third party, so there is nothing valid to supersede. */
        supersedesId: z.string().nullable(),
        /** How sure the classifier is that this is a genuine, correctly-
         * understood statement — see `SYSTEM_PROMPT`'s scoring guidance.
         * 1.0 for an explicit, unambiguous self-statement; lower for
         * anything hedged or inferred. Not a truth signal about the world,
         * only about how confidently this call read the message. */
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(MAX_CANDIDATES_PER_MESSAGE),
});

const SYSTEM_PROMPT = `You read one WhatsApp message and decide whether it states a durable fact \
worth remembering — either a SELF-report about the person who SENT it, or a claim about a named \
THIRD PARTY the message explicitly identifies.

Extract a self-reported candidate (subjectName: null) when the sender is describing something about \
THEMSELVES: a preference ("I prefer written updates"), a skill, a commitment they are making ("I'll \
handle the venue"), a plain fact about themselves, or a correction to something believed about \
themselves.

Extract a third-party candidate (subjectName: the exact name as said) when the sender states \
something about someone else BY NAME — e.g. "Priya owns the venue now" → subjectName: "Priya", \
content: "Owns the venue now". You are not responsible for confirming which real contact that name \
refers to — a separate, deterministic step verifies the name resolves to exactly one real contact \
before anything is stored, and silently discards the candidate otherwise. Extract it in good faith \
even if you are not certain the name will resolve. Only ever name ONE person per candidate, using \
the name exactly as the message said it, and only when the message is unambiguous about who it is \
about. supersedesId must be null for every third-party candidate — you are only shown what is \
currently believed about the SENDER, never about anyone else, so there is nothing valid to supersede.

Do NOT extract routine chat, greetings, questions, or anything not meant to be a durable statement.

Do NOT extract casual banter, jokes, memes, boasts, exaggeration, or crude/insulting remarks, even when \
phrased as a flat, confident-sounding statement. A message can read as grammatically identical to a genuine \
self-report ("I am the strongest person here") while actually being a joke, a meme reference, or friends \
ribbing each other — group chat, especially in informal mixed-language slang, is full of this. Confidence \
scoring alone is not the guard here: something can read as unambiguous banter and still deserve confidence \
0 candidates (i.e. nothing extracted at all), not a low-confidence extraction. Ask yourself: would a person \
reading this out of context, told "this is a durable fact about the sender," find it plausible as sincere \
self-description, or does it read like something said for humor, shock value, or bravado among friends? \
When it's the latter, extract nothing. This applies just as much to a third-party candidate: a message that \
names someone only to joke about, insult, or rib them is NOT a sincere claim about that person and must not \
be extracted, even though it names them explicitly — a third-party candidate requires the message to be \
sincerely informational (a role, responsibility, ownership of something, or a plain fact), not banter aimed \
at them.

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

For every candidate, also set confidence (0 to 1): how sure YOU are that this is a genuine, correctly- \
understood statement, not whether it's true. Use 1.0 for something explicit and unambiguous ("I prefer \
written updates"). Use something lower for anything hedged, sarcastic, joking, or where the wording \
leaves room for a different reading ("I guess I'll handle the venue this time" is a weaker commitment \
than "I'll handle the venue"). This is a read on your own certainty, not a survey of how important or \
interesting the fact is.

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
  /**
   * Plan 0006 D4 — `null` in a deployment with no organization row, which
   * makes third-party name resolution impossible rather than unrestricted
   * (the same posture `tools/memory/server.ts`'s `share` tool already takes
   * for `organizationId === null`): every third-party candidate is
   * discarded, self-reported extraction is unaffected.
   */
  readonly organizationId: string | null;
  /**
   * `false` for `handle-message.ts`'s `alwaysExtract` path only — an
   * admitted-but-untriggered message never produces a reply, so there is no
   * message to attach `describeExtraction`'s supersede notice to at all.
   * Found in review, 2026-08-22: without this, a fact stated in that shape
   * of message could silently overwrite a stored one with nobody ever told
   * — the exact "fabricated correction destroys a true row unnoticed"
   * failure plan 0001 P1 already fixed for shared rows, recurring here for
   * every row regardless of sharing. Reuses that same soft-supersede
   * mechanism (kept, not overwritten) rather than adding a second one.
   * `undefined`/`true` (every other caller, all of which go through a real
   * reply) keeps today's hard-supersede-by-default behaviour unchanged.
   */
  readonly allowSupersede?: boolean;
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
 * A caption-less media message rendered as literal placeholder text, rather
 * than the empty string a live `InboundMessage.text` would carry (`kind ===
 * "image"` etc. with no caption is `null`, so `body` becomes `""` and the
 * empty-text guard above already catches it). A bulk import that reads a
 * WhatsApp *text export* sees the literal words "image omitted"/"sticker
 * omitted"/etc. instead — real, non-empty text with zero actual content.
 *
 * Confirmed live (2026-08-20, GDG chapter historical import): fed one of
 * these, the classifier did not correctly extract nothing — it produced a
 * specific, confident fabricated fact ("I am 56 inch ka seena", a stock
 * meme phrase) that matched something already sitting in its own
 * "currently believed" context for that sender, from *two different*
 * placeholder messages independently. Whatever caused that particular
 * anchoring, the fix that matters is upstream of it: a message with no real
 * content has nothing to extract, and must never reach the classifier at
 * all — same posture as the empty-string case one line above.
 */
const CONTENTLESS_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "image omitted",
  "video omitted",
  "audio omitted",
  "sticker omitted",
  "document omitted",
  "gif omitted",
  "contact card omitted",
  "<media omitted>",
]);

function isContentlessPlaceholder(text: string): boolean {
  return CONTENTLESS_PLACEHOLDERS.has(text.trim().toLowerCase());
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
  if (isContentlessPlaceholder(input.messageText)) return NOTHING_EXTRACTED;
  // Most recent first, capped — see SUPERSEDE_CANDIDATE_LIMIT. `getOwnRecord`
  // already returns newest-first, so slicing keeps the rows most likely to be
  // contradicted by something said today.
  const existing = (await getOwnRecord(db, input.senderJid, input.turn)).rows.slice(
    0,
    SUPERSEDE_CANDIDATE_LIMIT,
  );
  const existingIds = idsOf(existing);

  let outcome;
  try {
    outcome = await callOpenAiClassifier(
      config,
      {
        systemPrompt: SYSTEM_PROMPT,
        userContent: {
          message: input.messageText,
          currentlyBelieved: existing.map((row) => ({
            id: row.id,
            kind: row.kind,
            content: row.content,
          })),
        },
        schema: candidateSchema,
        schemaName: "memory_candidates",
        maxOutputTokens: 1024,
      },
      { event: "extractMemoriesFromTurn" },
    );
  } catch (cause) {
    deps.log.error(
      { err: cause },
      "memory: extraction classifier call failed — extracting nothing this turn",
    );
    return NOTHING_EXTRACTED;
  }

  if (outcome.kind !== "ok") {
    deps.log.warn(
      { outcome: outcome.kind },
      "memory: extraction classifier returned an unusable response — extracting nothing this turn",
    );
    return NOTHING_EXTRACTED;
  }

  const { scope, scopeGroupJid } = defaultScope(input.isGroup, input.chatId);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const replaced: ReplacedMemory[] = [];
  const kept: KeptContradiction[] = [];

  for (const candidate of outcome.parsed.candidates) {
    // Plan 0006 D4 — resolve a third-party candidate's named subject to
    // exactly one real contact, or discard it silently. Never a guess: an
    // ambiguous or unresolvable name is a lost fact, not a wrongly-attributed
    // one. `organizationId === null` makes this resolution impossible rather
    // than unrestricted, so every third-party candidate is discarded in that
    // deployment state, matching `tools/memory/server.ts`'s `share` tool's
    // own posture for the same condition.
    let subjectJid = input.senderJid;
    let isThirdParty = false;
    if (candidate.subjectName !== null) {
      if (input.organizationId === null) continue;
      const resolved = await resolvePersonTargetByName(
        db,
        input.organizationId,
        candidate.subjectName,
      );
      if (!resolved.ok) {
        deps.log.debug(
          { senderJid: input.senderJid, reason: resolved.reason },
          "memory: third-party candidate discarded — named subject did not resolve to exactly one contact",
        );
        continue; // not_found or ambiguous — discard, never guess
      }
      if (resolved.contactJid !== input.senderJid) {
        subjectJid = resolved.contactJid;
        isThirdParty = true;
      }
      // else: the sender named themselves in the third person — treated as
      // an ordinary self-report below, confidence uncapped, supersede-
      // eligible via `existingIds` exactly like any other self-report.
    }

    // A third-party candidate is never supersede-eligible in this pass — the
    // "currently believed" set shown to the classifier is about the SENDER,
    // never about a third party, so `existingIds` has nothing valid for it
    // to correct. If the actual subject later self-reports something that
    // contradicts this row, THEIR OWN self-report supersedes it through this
    // same mechanism (`getOwnRecord`'s candidate query keys on `subjectJid`
    // alone, not `authoredByJid` — verified, not assumed) — that is the
    // "denial supersedes it" behaviour, and it needs no special case here.
    const targetId =
      !isThirdParty && candidate.supersedesId !== null && existingIds.has(candidate.supersedesId)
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
    // Deliberately still NOT keyed on `confidence` for the supersede decision
    // itself: the classifier now scores confidence (see `SYSTEM_PROMPT`), but
    // a low-confidence read of a contradiction is not evidence the old row is
    // still correct — it's just a less certain reading of the new one. The
    // shared-row exception above is the only thing gating supersession here.
    let supersede: { id: string; allowedSupersedeIds: ReadonlySet<string> } | undefined;
    if (targetId !== null) {
      const grants = (await loadGrantsFor(db, "memory", [targetId])).get(targetId);
      const isShared = grants !== undefined && grants.length > 0;
      // `input.allowSupersede === false` joins the shared-row check above as
      // a second, independent reason to keep both rather than overwrite —
      // see this input field's own doc comment.
      if (isShared || input.allowSupersede === false) {
        kept.push({
          keptId: targetId,
          keptContent: byId.get(targetId)?.content ?? "",
          newContent: candidate.content,
          reason: isShared ? "shared" : "no-reply-path",
        });
        deps.log.info(
          { memoryId: targetId, senderJid: input.senderJid, isShared },
          isShared
            ? "memory: not superseding a shared row — keeping both and surfacing the contradiction"
            : "memory: not superseding — this extraction has no reply to surface the change through",
        );
      } else {
        supersede = { id: targetId, allowedSupersedeIds: existingIds };
      }
    }

    // One call per candidate rather than one per message: the vector must
    // describe the extracted statement ("Prefers async written updates"), not
    // the raw chat line it came from, or recall would be matching against
    // phrasing the row does not contain.
    const embedding = deps.embedder ? await deps.embedder.embed(candidate.content) : null;

    // Plan 0006 D2: composite confidence is the MINIMUM of its inputs, never
    // an optimistic blend — a third-party attribution is never more certain
    // than `THIRD_PARTY_CONFIDENCE_CEILING`, however confidently the
    // classifier read the underlying statement.
    const confidence = isThirdParty
      ? Math.min(candidate.confidence, THIRD_PARTY_CONFIDENCE_CEILING)
      : candidate.confidence;

    try {
      await insertMemory(
        db,
        {
          subjectJid,
          scope,
          scopeGroupJid,
          embedding,
          kind: candidate.kind,
          content: candidate.content,
          sourceMessageId: input.sourceMessageId,
          authoredByJid: input.senderJid,
          confidence,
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
      deps.log.debug(
        {
          senderJid: input.senderJid,
          kind: candidate.kind,
          isThirdParty,
          superseded: supersede !== undefined,
        },
        "memory: extracted candidate inserted",
      );
    } catch (cause) {
      deps.log.error(
        { err: cause, senderJid: input.senderJid, kind: candidate.kind },
        "memory: failed to insert an extracted candidate — skipping it",
      );
    }
  }

  if (outcome.parsed.candidates.length > 0) {
    deps.log.info(
      {
        senderJid: input.senderJid,
        candidateCount: outcome.parsed.candidates.length,
        replacedCount: replaced.length,
        keptCount: kept.length,
      },
      "memory: extraction pass finished for this turn",
    );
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
  /**
   * Why this wasn't superseded — `"shared"` (the original reason, a row
   * with active grants) or `"no-reply-path"` (`allowSupersede: false`,
   * `handle-message.ts`'s `alwaysExtract` — no reply exists to surface a
   * supersede notice through at all). Added in review after `kept` gained
   * a second cause: `describeExtraction` (`agent/turn.ts`) previously had
   * only one hardcoded explanation ("because that one has been shared with
   * others"), which would have been actively wrong for this reason had
   * anything ever rendered it — currently nothing does, since
   * `alwaysExtract`'s outcome is never surfaced through a reply, but this
   * closes the latent trap for the next caller that does both at once.
   */
  readonly reason: "shared" | "no-reply-path";
}

export interface ExtractionOutcome {
  readonly replaced: readonly ReplacedMemory[];
  readonly kept: readonly KeptContradiction[];
}

const NOTHING_EXTRACTED: ExtractionOutcome = { replaced: [], kept: [] };
