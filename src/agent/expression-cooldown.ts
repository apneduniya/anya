/**
 * Deterministic cooldown/budget for Anya's own persona "expression markers" —
 * stickers, the telepathy-gag flourish (👁️👁️ / "Anya knows"), and named
 * catchphrases ("waku waku", "~nya") — plus a flat per-reply emoji density
 * cap. Each category has its own independent window; a sticker cooldown
 * never gates a catchphrase and vice versa, since their actual frequency in
 * a real conversation has no reason to move together.
 *
 * Same philosophy as `cooldown.ts`'s speak-gate (Core Rule 1): the model only
 * writes the words, deterministic code decides what's eligible. Derived
 * entirely from `messages` (already durable, already multi-instance-safe,
 * unlike `cooldown.ts`'s own in-memory state) — no new table, no new
 * persisted state, and no change to ADR 0011's fresh-session-per-turn rule.
 *
 * What this deliberately does NOT cover: generic "exaggerated emotional
 * expression" or "childish phrasing" — those are style registers, not
 * discrete tokens, and there is no reliable regex for them. Making that
 * deterministic would need a second model call to judge tone, which just
 * relocates the "prose guidance, not enforced" problem rather than solving
 * it. Those stay prompt-guidance plus the human-reviewed verification
 * corpus, same as before this file existed.
 */
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { messages } from "../db/schema.js";
import { ANYA_CONTACT_JID } from "../transport/repository.js";
import { MAX_BUBBLES_PER_TURN } from "./bubble-marker.js";
import { type StickerMood } from "./persona/stickers/manifest.js";

/**
 * Every cooldown/lookback constant below is denominated in `messages`
 * *rows*, and was originally sized assuming one row per turn (a fair
 * assumption when this file was written — `bubble-marker.ts`'s newline-
 * default split, PR #28, made that assumption false: a single turn now
 * routinely produces several rows, up to `MAX_BUBBLES_PER_TURN`). Left
 * un-scaled, a cooldown meant to hold for ~N *conversational turns* could
 * be satisfied by bubbles from a *single* turn's own multi-bubble reply,
 * silently weakening every guarantee in this file (code review, PR #28 —
 * a real, confirmed regression, not a hypothetical).
 *
 * Scaled by `MAX_BUBBLES_PER_TURN` as a conservative, worst-case
 * mitigation rather than a precise fix: a precise fix needs a real
 * per-turn grouping (a `messages` column tying every bubble back to the
 * turn that produced it), which is a schema change out of scope for a
 * texting-cadence PR. Scaling every constant by the same worst-case
 * factor keeps "N turns must pass" holding even when every intervening
 * turn maxes out its bubble count — at the cost of a longer effective
 * cooldown than before in the common case where most turns don't. That
 * trade (a guarantee that's now too conservative sometimes, rather than
 * silently too loose) is the safe direction — same posture this file's
 * own header already takes ("a marker becomes eligible a little early,
 * never stuck forbidden forever" is the *other* safe direction this
 * module already accepts elsewhere).
 */
const COOLDOWN_ROWS_PER_TURN = MAX_BUBBLES_PER_TURN;

/** How many of Anya's own most recent messages in this chat must pass
 * without a given marker before it's eligible again. Independent per
 * category on purpose — deliberately not one shared number. Defaults, not
 * measured against a frequency baseline in the source material (no such
 * baseline was verifiable) — revisit if real usage shows these are too
 * tight or too loose. */
export const STICKER_COOLDOWN_MESSAGES = 3 * COOLDOWN_ROWS_PER_TURN;
export const CATCHPHRASE_COOLDOWN_MESSAGES = 4 * COOLDOWN_ROWS_PER_TURN;
export const TELEPATHY_GAG_COOLDOWN_MESSAGES = 5 * COOLDOWN_ROWS_PER_TURN;

/** How many of Anya's own most recent messages are checked for "has this
 * exact emoji character already appeared" before a repeat is stripped.
 * Deliberately generic rather than a fourth named pattern: 👁️👁️/"waku
 * waku"/"~nya" are three *specific* flourishes worth a hand-tuned cooldown
 * each, but any single emoji — 👀, 🔥, whatever the model reaches for next —
 * can turn into the exact same stamped-catchphrase problem `style.chat`
 * already names ("never stamp the same catchphrase into every reply of a
 * given type") the moment it lands at the end of several replies in a row.
 * Live-observed 2026-08-15: five consecutive replies in one real DM each
 * ended in 👀 — a character that was never in the character file at all, so
 * this is the model's own emergent tic, not one this codebase ever
 * scripted. Hardcoding "👀" as a fourth pattern would only refight this
 * exact bug the next time the model latches onto a different emoji instead
 * — the general fix is to cool down *whichever* emoji Anya herself only
 * just used, not any one specific character. */
export const EMOJI_REPEAT_COOLDOWN_MESSAGES = 3 * COOLDOWN_ROWS_PER_TURN;

/** A flat per-reply ceiling, not a cross-turn cooldown — "emoji frequency"
 * is its own category (distinct from the telepathy-gag/catchphrase markers
 * above, which happen to often be emoji-bearing too). Cheap and orthogonal:
 * this doesn't care what happened in previous messages, only how many
 * emoji land in the one reply being sent right now. */
const MAX_EMOJI_PER_REPLY = 2;

/** Enough of Anya's own past messages to evaluate the widest cooldown window
 * above (`TELEPATHY_GAG_COOLDOWN_MESSAGES`) — kept as its own small, targeted
 * query rather than reusing `history.ts`'s mixed-sender `HISTORY_MESSAGE_LIMIT`
 * window, because a busy chat full of other people's messages would otherwise
 * silently push Anya's own recent sends out of a shared window long before
 * their cooldown actually expired. Degrading to "cooldown looks expired" once
 * a lookback genuinely can't see far enough back is the safe failure
 * direction (a marker becomes eligible a little early, never stuck forbidden
 * forever). Derived from the widest cooldown rather than hardcoded, so the
 * two constants can't silently drift apart the way they would have if this
 * PR had only scaled one of them. */
const LOOKBACK_LIMIT = TELEPATHY_GAG_COOLDOWN_MESSAGES + 1;

const CATCHPHRASE_PATTERN = /waku waku|~nya\b/i;
const TELEPATHY_GAG_PATTERN = /👁️\s*👁️|anya knows/i;
/** Covers the character file's actual emoji usage (faces, hands, symbols
 * like 🎉/💪/🌸) — not an attempt at a fully spec-complete Unicode
 * emoji-property implementation, just enough to count density accurately
 * for what this bot itself ever produces. */
const EMOJI_PATTERN = /\p{Extended_Pictographic}/gu;

export interface RecentAnyaMessage {
  readonly kind: string;
  readonly body: string;
}

export interface ExpressionBudget {
  readonly stickerAllowed: boolean;
  readonly catchphraseAllowed: boolean;
  readonly telepathyGagAllowed: boolean;
  /** Distinct emoji characters that appeared in any of Anya's own last
   * `EMOJI_REPEAT_COOLDOWN_MESSAGES` messages in this chat — each is on
   * cooldown until they age out of that window. Empty, not absent, when
   * nothing is on cooldown, so callers never need an existence check. */
  readonly recentlyUsedEmoji: readonly string[];
}

/** Anya's own last few messages in this one chat, most recent first — the
 * raw material `computeExpressionBudget` scores against. A separate query
 * from `history.ts`'s, deliberately (see `LOOKBACK_LIMIT`'s doc comment). */
export async function loadRecentAnyaMessages(
  db: Db,
  chatId: string,
): Promise<readonly RecentAnyaMessage[]> {
  return db
    .select({ kind: messages.kind, body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.chatId, chatId),
        eq(messages.senderJid, ANYA_CONTACT_JID),
      ),
    )
    .orderBy(desc(messages.sentAt))
    .limit(LOOKBACK_LIMIT);
}

/** How many of `recent` (most-recent-first) precede the first match of
 * `test` — 0 if her very last message matched, null if nothing in the
 * lookback window matched at all (in which case the category is allowed,
 * there being nothing to cool down from). */
function messagesSinceLastMatch(
  recentMostRecentFirst: readonly RecentAnyaMessage[],
  test: (m: RecentAnyaMessage) => boolean,
): number | null {
  const index = recentMostRecentFirst.findIndex(test);
  return index === -1 ? null : index;
}

export function computeExpressionBudget(
  recentMostRecentFirst: readonly RecentAnyaMessage[],
): ExpressionBudget {
  const sinceSticker = messagesSinceLastMatch(
    recentMostRecentFirst,
    (m) => m.kind === "sticker",
  );
  const sinceCatchphrase = messagesSinceLastMatch(recentMostRecentFirst, (m) =>
    CATCHPHRASE_PATTERN.test(m.body),
  );
  const sinceTelepathyGag = messagesSinceLastMatch(recentMostRecentFirst, (m) =>
    TELEPATHY_GAG_PATTERN.test(m.body),
  );

  // Every distinct emoji across the cooldown window, not just the single
  // most recent message — a tic that alternates between the last two
  // replies (👀, then 👀 again two turns later) is exactly as much of a
  // stamp as five in a row, and a last-message-only check would miss it.
  const recentlyUsedEmoji = [
    ...new Set(
      recentMostRecentFirst
        .slice(0, EMOJI_REPEAT_COOLDOWN_MESSAGES)
        .flatMap((m) => m.body.match(EMOJI_PATTERN) ?? []),
    ),
  ];

  return {
    stickerAllowed:
      sinceSticker === null || sinceSticker >= STICKER_COOLDOWN_MESSAGES,
    catchphraseAllowed:
      sinceCatchphrase === null ||
      sinceCatchphrase >= CATCHPHRASE_COOLDOWN_MESSAGES,
    telepathyGagAllowed:
      sinceTelepathyGag === null ||
      sinceTelepathyGag >= TELEPATHY_GAG_COOLDOWN_MESSAGES,
    recentlyUsedEmoji,
  };
}

/** A computed fact fed into the prompt, not "occasional" prose — the model
 * is told plainly what's eligible this turn. This is a courtesy, not the
 * guarantee: `enforceExpressionBudget` below is what actually holds the
 * line if the model uses a suppressed marker anyway. */
export function buildExpressionDirective(budget: ExpressionBudget): string {
  const line = (label: string, allowed: boolean): string =>
    `- ${label}: ${
      allowed
        ? "available"
        : "not available this turn — used too recently in this chat"
    }`;
  const lines = [
    "[Expression availability this turn — computed by the system, not a request:",
    line("sticker", budget.stickerAllowed),
    line('"waku waku" / "~nya"', budget.catchphraseAllowed),
    line('telepathy gag (👁️👁️ / "Anya knows")', budget.telepathyGagAllowed),
  ];
  if (budget.recentlyUsedEmoji.length > 0) {
    lines.push(
      `- emoji already used in your last few replies here — pick a different one, or none at all, don't repeat these: ${budget.recentlyUsedEmoji.join(" ")}`,
    );
  }
  lines.push(
    "When something is marked not available, just say the same thing in plain words instead — it isn't a gap to explain or apologise for, simply don't reach for it. If it appears anyway, it will be removed before sending.]",
  );
  return lines.join("\n");
}

/** Whole-phrase removal, safe only because these are detachable flourishes
 * by design (persona.md: "~nya" is a suffix, 👁️👁️ is a textual flourish),
 * never grammatically load-bearing — unlike stripping an arbitrary word out
 * of a sentence, removing one of these can't leave a sentence that doesn't
 * parse. Cleans up the whitespace/stray punctuation a removal can leave
 * behind. */
/**
 * Cleans up whitespace left behind by stripping a phrase/emoji out of the
 * middle of a reply, **without** ever destroying a newline — `bubble-
 * marker.ts`'s newline-default splitting runs after every function in this
 * file, and a blind `\s{2,}` collapse (the original version here) silently
 * ate a blank-line paragraph break down to a single space before
 * `extractBubbleMarkers` ever saw it, defeating that feature for any reply
 * that also happened to trip a cooldown here (code review, PR #28 — a real,
 * confirmed bug, not a hypothetical). Collapses repeated *horizontal*
 * whitespace and repeated newlines each to a single instance of themselves,
 * and trims horizontal whitespace hugging a newline, so a single or blank-
 * line break the model wrote survives intact for the split step downstream.
 */
function collapseExtraWhitespace(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function stripPhrase(text: string, pattern: RegExp): string {
  return (
    collapseExtraWhitespace(text.replace(pattern, ""))
      .replace(/\s+([,.!?])/g, "$1")
      // A phrase removed from the very front of the reply can leave an
      // orphaned leading punctuation mark behind (e.g. "Waku waku, that's
      // huge!" -> ", that's huge!") — the whitespace-only cleanup above
      // doesn't touch that, so it needs its own pass.
      .replace(/^[,.!?]+\s*/, "")
      .trim()
  );
}

/**
 * The actual enforcement. Two independent effects: a suppressed sticker is
 * dropped entirely (clean — a sticker is a separate send, never entangled
 * with the text), a suppressed catchphrase/telepathy-gag phrase is stripped
 * out of the text itself. Applied regardless of whether the pre-generation
 * directive was heeded — this is the hard backstop, the directive is only
 * ever a courtesy.
 */
export function enforceExpressionBudget(
  text: string,
  sticker: StickerMood | null,
  budget: ExpressionBudget,
): { readonly text: string; readonly sticker: StickerMood | null } {
  let result = text;
  if (!budget.catchphraseAllowed)
    result = stripPhrase(result, CATCHPHRASE_PATTERN);
  if (!budget.telepathyGagAllowed)
    result = stripPhrase(result, TELEPATHY_GAG_PATTERN);
  // A single emoji character, not a phrase — remove just that character
  // wherever it appears, never the surrounding words (unlike the two
  // phrase-strips above, an emoji tic is rarely the only content of the
  // sentence it's stamped onto).
  for (const emoji of budget.recentlyUsedEmoji) {
    result = result.split(emoji).join("");
  }
  if (budget.recentlyUsedEmoji.length > 0) {
    result = collapseExtraWhitespace(result)
      .replace(/\s+([,.!?])/g, "$1")
      .trim();
  }
  return {
    text: result,
    sticker: budget.stickerAllowed ? sticker : null,
  };
}

/** Flat per-reply emoji ceiling — independent of every cooldown above.
 * Keeps the first `max` emoji encountered and drops the rest, rather than
 * dropping from the front, so an opening flourish isn't the one penalised. */
export function capEmojiDensity(
  text: string,
  max: number = MAX_EMOJI_PER_REPLY,
): string {
  let count = 0;
  return collapseExtraWhitespace(
    text.replace(EMOJI_PATTERN, (match) => {
      count += 1;
      return count <= max ? match : "";
    }),
  );
}
