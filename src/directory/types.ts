/**
 * `DirectorySource` — the batch people-directory port (ADR 0009). Read-only,
 * one method, deliberately minimal: normalisation and matching happen
 * downstream (`normalise.ts`), not here. No vendor type crosses this
 * boundary — `google-sheets/` is the only directory that may import
 * `google-spreadsheet` or `google-auth-library` (`.oxlintrc.json`-enforced).
 */

export interface RawDirectoryRow {
  /** 1-indexed, matching the source's own row numbering — for error messages
   * a human can act on ("row 14 has an unparseable phone number"). */
  readonly rowNumber: number;
  /** Header name → cell value, exactly as read. Never assume which keys are
   * present — a source may omit a column entirely for a blank row. */
  readonly fields: Readonly<Record<string, string>>;
}

export interface DirectorySource {
  fetchRows(): Promise<readonly RawDirectoryRow[]>;
}
