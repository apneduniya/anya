/**
 * `createGoogleSheetsDirectorySource` — the only export from this directory,
 * and (with `client.ts`/`errors.ts`) the only place that may import
 * `google-spreadsheet`/`google-auth-library` (`.oxlintrc.json`-enforced).
 */
import type { DirectorySource, RawDirectoryRow } from "../types.js";
import { connectSpreadsheet, type GoogleSheetsClientConfig } from "./client.js";
import { toVendorError } from "./errors.js";

export function createGoogleSheetsDirectorySource(
  config: GoogleSheetsClientConfig,
): DirectorySource {
  return {
    async fetchRows(): Promise<readonly RawDirectoryRow[]> {
      try {
        const sheet = await connectSpreadsheet(config);
        // google-spreadsheet's own GoogleSpreadsheetRow pads short rows to the
        // header's length internally (verified against its source: "pad
        // _rawData with empty strings so it always matches header length") —
        // Google's documented trailing-empty-cell omission is already handled
        // for us here, not something this adapter needs to defend against.
        const rows = await sheet.getRows();
        return rows.map(
          (row): RawDirectoryRow => ({
            rowNumber: row.rowNumber,
            fields: row.toObject() as Record<string, string>,
          }),
        );
      } catch (cause) {
        throw toVendorError(cause, {
          event: "fetchRows",
          spreadsheetId: config.spreadsheetId,
          sheetName: config.sheetName,
        });
      }
    },
  };
}
