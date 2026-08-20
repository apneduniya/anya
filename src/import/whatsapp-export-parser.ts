/**
 * Parses a WhatsApp "export chat as text" file (`_chat.txt`) into an ordered
 * list of lines. Pure and synchronous — no I/O, no DB, no network — so it can
 * be unit-tested against synthetic sample text without ever needing a real
 * export to develop or verify against.
 *
 * Supports both text-export layouts WhatsApp ships today:
 *   Android: `31/12/23, 23:59 - Name: message text`
 *   iOS:     `[31/12/23, 11:59:59 PM] Name: message text`
 * iOS wraps the timestamp in invisible LRM/RLM marks (U+200E/U+200F) —
 * stripped before matching. A line that doesn't start with a recognised
 * timestamp is a continuation of the previous message: WhatsApp's own export
 * never re-wraps a timestamp mid-message, so this is a safe, lossless rule
 * for multi-line texts.
 *
 * A day/month order flag is required rather than guessed: `1/2/24` is either
 * 1 Feb or 2 Jan depending on the exporting phone's locale, and guessing
 * wrong silently misdates every message rather than failing loudly.
 */
import { DateTime } from "luxon";

export type DateOrder = "DMY" | "MDY";

export interface ParsedExportLine {
  readonly sentAt: Date;
  /** `null` for a system/notification line (e.g. "X added Y", the
   * end-to-end-encryption notice) — WhatsApp's export gives these no
   * "Name: " prefix, so there is no sender to attribute them to. */
  readonly senderName: string | null;
  readonly text: string;
}

export interface ParseResult {
  readonly messages: readonly ParsedExportLine[];
  /** Lines that matched a timestamp but had no "Name: " split — counted, not
   * content-logged (AGENTS.md PII posture: this file never surfaces the
   * actual text of what it parses, only counts). */
  readonly systemLineCount: number;
}

const INVISIBLE_MARKS = /[‎‏]/g;

const ANDROID_PREFIX =
  /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s(\d{1,2}):(\d{2})(?:\s?([AaPp][Mm]))?\s[-–]\s(.*)$/s;
const IOS_PREFIX =
  /^\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s(\d{1,2}):(\d{2}):(\d{2})(?:\s?([AaPp][Mm]))?]\s(.*)$/s;

interface TimestampGroups {
  readonly day: string;
  readonly month: string;
  readonly year: string;
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
  readonly meridiem: string | undefined;
  readonly rest: string;
}

function matchAndroid(line: string): TimestampGroups | null {
  const m = ANDROID_PREFIX.exec(line);
  if (!m) return null;
  const [, day, month, year, hour, minute, meridiem, rest] = m;
  if (!day || !month || !year || !hour || !minute || rest === undefined) {
    return null;
  }
  return { day, month, year, hour, minute, second: "0", meridiem, rest };
}

function matchIos(line: string): TimestampGroups | null {
  const m = IOS_PREFIX.exec(line);
  if (!m) return null;
  const [, day, month, year, hour, minute, second, meridiem, rest] = m;
  if (
    !day ||
    !month ||
    !year ||
    !hour ||
    !minute ||
    !second ||
    rest === undefined
  ) {
    return null;
  }
  return { day, month, year, hour, minute, second, meridiem, rest };
}

function toFullYear(y: string): number {
  if (y.length === 4) return Number(y);
  return Number(y) + 2000;
}

function buildDate(g: TimestampGroups, dateOrder: DateOrder): Date | null {
  const dayNum = Number(g.day);
  const monthNum = Number(g.month);
  const [day, month] =
    dateOrder === "DMY" ? [dayNum, monthNum] : [monthNum, dayNum];

  let hour = Number(g.hour);
  if (g.meridiem) {
    const isPm = g.meridiem.toLowerCase() === "pm";
    hour = (hour % 12) + (isPm ? 12 : 0);
  }

  const dt = DateTime.fromObject({
    year: toFullYear(g.year),
    month,
    day,
    hour,
    minute: Number(g.minute),
    second: Number(g.second),
  });
  return dt.isValid ? dt.toJSDate() : null;
}

/**
 * Splits "Name: message" on the first ": ". Non-greedy and length-bounded on
 * purpose: a message's own text may itself contain a colon further along the
 * line ("check this: http://x.com"), and a display name is never anywhere
 * near 100 characters, so this heuristic — the same one every open-source
 * WhatsApp-export parser uses — resolves the ambiguity correctly in
 * practice. A system/notification line ("Priya added Rahul") has no such
 * split at all and returns `null`.
 */
function splitSenderAndText(
  rest: string,
): { senderName: string; text: string } | null {
  const match = /^([^:\n]{1,100}?): (.*)$/s.exec(rest);
  if (!match) return null;
  const [, senderName, text] = match;
  if (senderName === undefined || text === undefined) return null;
  return { senderName: senderName.trim(), text };
}

export function parseWhatsAppExport(
  raw: string,
  dateOrder: DateOrder,
): ParseResult {
  const cleaned = raw.replace(INVISIBLE_MARKS, "");
  const lines = cleaned.split(/\r\n|\r|\n/);

  const messages: ParsedExportLine[] = [];
  let systemLineCount = 0;

  for (const line of lines) {
    const groups = matchAndroid(line) ?? matchIos(line);

    if (!groups) {
      // Continuation of the previous message — see header comment.
      const lastIndex = messages.length - 1;
      const last = messages[lastIndex];
      if (last && line.length > 0) {
        messages[lastIndex] = { ...last, text: `${last.text}\n${line}` };
      }
      continue;
    }

    const sentAt = buildDate(groups, dateOrder);
    if (!sentAt) continue;

    const split = splitSenderAndText(groups.rest);
    if (!split) {
      systemLineCount++;
      messages.push({ sentAt, senderName: null, text: groups.rest });
      continue;
    }
    messages.push({ sentAt, senderName: split.senderName, text: split.text });
  }

  return { messages, systemLineCount };
}
