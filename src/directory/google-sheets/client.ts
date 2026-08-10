/**
 * Service-account auth + the `google-spreadsheet` client construction. The
 * only file that touches `JWT`/`GoogleSpreadsheet` directly, so "what did we
 * actually configure and why" has one place to answer it — same shape as
 * `transport/zaileys/client.ts`.
 */
import { readFile } from "node:fs/promises";
import { JWT } from "google-auth-library";
import { GoogleSpreadsheet } from "google-spreadsheet";

/**
 * Read-only on purpose (ADR 0009: write-back is deferred along with the
 * chat-driven promote/demote command). Narrower scope than the write scope
 * means a leaked key can only ever read this one sheet, never modify it.
 */
const SHEETS_READONLY_SCOPE =
  "https://www.googleapis.com/auth/spreadsheets.readonly";

interface ServiceAccountKey {
  readonly client_email: string;
  readonly private_key: string;
}

function isServiceAccountKey(value: unknown): value is ServiceAccountKey {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { client_email?: unknown }).client_email === "string" &&
    typeof (value as { private_key?: unknown }).private_key === "string"
  );
}

/**
 * Reads and parses the downloaded service-account JSON key file. Throws with
 * a specific, actionable message on each distinct failure — a missing file
 * and a malformed one look identical to a generic catch-all otherwise, and an
 * operator reading a boot-failure log needs to know which one they're facing.
 */
export async function loadServiceAccountKey(
  keyPath: string,
): Promise<ServiceAccountKey> {
  let raw: string;
  try {
    raw = await readFile(keyPath, "utf8");
  } catch (cause) {
    throw new Error(
      `could not read the Google service-account key file at "${keyPath}" — see agents/workflows/google-sheets-setup.md`,
      { cause },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      `the file at "${keyPath}" is not valid JSON — re-download the service-account key from Google Cloud Console`,
      { cause },
    );
  }

  if (!isServiceAccountKey(parsed)) {
    throw new Error(
      `the file at "${keyPath}" is missing "client_email" or "private_key" — this doesn't look like a Google service-account key`,
    );
  }
  return parsed;
}

export interface GoogleSheetsClientConfig {
  readonly spreadsheetId: string;
  readonly sheetName: string;
  readonly serviceAccountKeyPath: string;
}

/**
 * Constructs the authenticated `GoogleSpreadsheet` document and resolves the
 * one worksheet this adapter reads from. `loadInfo()` is what actually
 * exercises the auth + permission + spreadsheet-id path — call sites should
 * expect this, not construction, to be where auth/permission/not-found
 * failures surface (see google-sheets/errors.ts).
 */
export async function connectSpreadsheet(config: GoogleSheetsClientConfig) {
  const key = await loadServiceAccountKey(config.serviceAccountKeyPath);
  const auth = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: [SHEETS_READONLY_SCOPE],
  });

  const doc = new GoogleSpreadsheet(config.spreadsheetId, auth);
  await doc.loadInfo();

  const sheet = doc.sheetsByTitle[config.sheetName];
  if (!sheet) {
    const available = Object.keys(doc.sheetsByTitle).join(", ") || "(none)";
    throw new Error(
      `no tab named "${config.sheetName}" in this spreadsheet — available tabs: ${available}`,
    );
  }
  return sheet;
}
