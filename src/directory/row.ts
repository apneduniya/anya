/**
 * Pure mapping from a raw sheet row (header → cell value) to the fields this
 * pipeline actually needs, plus the one thing that must be caught *before*
 * the LLM ever runs: two rows claiming the same phone number
 * (agents/architecture/directory-sync.md case 4). Matching is always done on
 * phone number, never on name — two people can share a name; they cannot
 * share a WhatsApp JID.
 */
import { toJid, type Jid } from "../transport/jid.js";
import { normalisePhone } from "./phone.js";
import type { RawDirectoryRow } from "./types.js";

export interface DirectoryColumnConfig {
  readonly phone: string;
  readonly name: string;
  readonly domain: string;
  readonly role: string;
  readonly bio: string;
}

export interface ParsedRow {
  readonly rowNumber: number;
  readonly contactJid: Jid;
  readonly displayName: string | null;
  readonly domainText: string;
  readonly roleText: string;
  readonly bio: string | null;
  readonly socials: Readonly<Record<string, string>>;
  readonly rawSourceData: Readonly<Record<string, string>>;
}

export interface UnparseableRow {
  readonly rowNumber: number;
  readonly reason: string;
}

export interface ParseRowsResult {
  readonly parsed: readonly ParsedRow[];
  /** Phone-unparseable rows and duplicate-phone rows — neither ever reaches
   * the LLM or a contact/grant write. Every one is named, not silently dropped. */
  readonly skipped: readonly UnparseableRow[];
}

function cleanText(value: string | undefined): string {
  return (value ?? "").trim();
}

function cleanSocial(value: string | undefined): string | null {
  const trimmed = cleanText(value);
  return trimmed.length === 0 ? null : trimmed.replace(/^@/, "");
}

function toContactJid(e164: string): Jid {
  return toJid(`${e164.replace("+", "")}@s.whatsapp.net`);
}

function buildParsedRow(
  row: RawDirectoryRow,
  contactJid: Jid,
  columns: DirectoryColumnConfig,
  socialColumns: Readonly<Record<string, string>>,
): ParsedRow {
  const socials: Record<string, string> = {};
  for (const [platform, header] of Object.entries(socialColumns)) {
    const value = cleanSocial(row.fields[header]);
    if (value !== null) socials[platform] = value;
  }

  return {
    rowNumber: row.rowNumber,
    contactJid,
    displayName: cleanText(row.fields[columns.name]) || null,
    domainText: cleanText(row.fields[columns.domain]),
    roleText: cleanText(row.fields[columns.role]),
    bio: cleanText(row.fields[columns.bio]) || null,
    socials,
    rawSourceData: row.fields,
  };
}

/**
 * `socialColumns` is `{ platformKey: headerName }` — deterministic column
 * reads, no LLM involved (ADR 0009: socials are already one column per
 * platform, not a fuzzy-matching problem).
 */
export function parseRows(
  rows: readonly RawDirectoryRow[],
  columns: DirectoryColumnConfig,
  socialColumns: Readonly<Record<string, string>>,
  defaultCountry: string,
): ParseRowsResult {
  const skipped: UnparseableRow[] = [];

  // Pass 1: normalise every phone, group row numbers by the resulting E.164
  // value so a duplicate is detected by matching, not by any heuristic.
  const rowsByPhone = new Map<string, { row: RawDirectoryRow; jid: Jid }[]>();
  for (const row of rows) {
    const phoneRaw = cleanText(row.fields[columns.phone]);
    const normalised = normalisePhone(phoneRaw, defaultCountry);
    if (!normalised) {
      skipped.push({
        rowNumber: row.rowNumber,
        reason: `unparseable phone number: "${phoneRaw}"`,
      });
      continue;
    }
    const entry = { row, jid: toContactJid(normalised.e164) };
    const group = rowsByPhone.get(normalised.e164);
    if (group) group.push(entry);
    else rowsByPhone.set(normalised.e164, [entry]);
  }

  // Pass 2: a group of exactly one becomes a ParsedRow; a group of more than
  // one is a conflict — every row in it is skipped and named, none silently
  // "wins" (case 4).
  const parsed: ParsedRow[] = [];
  for (const group of rowsByPhone.values()) {
    const [only, ...rest] = group;
    if (only !== undefined && rest.length === 0) {
      parsed.push(buildParsedRow(only.row, only.jid, columns, socialColumns));
      continue;
    }
    const rowNumbers = group.map((g) => g.row.rowNumber);
    for (const { row } of group) {
      const others = rowNumbers.filter((n) => n !== row.rowNumber);
      skipped.push({
        rowNumber: row.rowNumber,
        reason: `same phone number as row(s) ${others.join(", ")} — conflict, neither applied`,
      });
    }
  }

  return { parsed, skipped: skipped.sort((a, b) => a.rowNumber - b.rowNumber) };
}
