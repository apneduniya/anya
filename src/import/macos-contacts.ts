/**
 * Exports the local macOS Contacts book via AppleScript, so a WhatsApp
 * export's display names (which never carry a phone number themselves — see
 * `name-resolution.ts`'s header comment) can be resolved to a real number.
 *
 * Deliberately never printed, logged, or returned through any channel other
 * than the caller's own in-memory value and (optionally) a local JSON cache
 * file the caller writes — this process never sends its output anywhere.
 *
 * Requires the terminal app driving `osascript` to hold macOS's Contacts
 * permission (System Settings → Privacy & Security → Contacts) — the first
 * call triggers that consent dialog. `AppleScriptPermissionError` is thrown
 * on a refusal so the caller can explain that rather than surface a raw
 * osascript stack.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ContactEntry {
  readonly name: string;
  readonly phones: readonly string[];
}

export class AppleScriptPermissionError extends Error {
  constructor() {
    super(
      "macOS refused Contacts access for this terminal app. Grant it under " +
        "System Settings → Privacy & Security → Contacts, then re-run.",
    );
    this.name = "AppleScriptPermissionError";
  }
}

// Unit/record separator control characters (ASCII 0x1f/0x1e), never
// legitimately present in a contact's own name or phone-number formatting —
// unlike tab/newline, which a name plausibly could contain.
const NAME_DELIM = "\x1f";
const PHONE_DELIM = "\x1e";
const LINE_DELIM = "\x1d";

/** One line per person: `name<0x1f>phone<0x1e>phone<0x1e>...`. */
const APPLESCRIPT = `
tell application "Contacts"
  set output to ""
  repeat with p in people
    set fullName to name of p
    set phoneValues to {}
    repeat with ph in phones of p
      set end of phoneValues to (value of ph)
    end repeat
    set AppleScript's text item delimiters to "${PHONE_DELIM}"
    set phoneJoined to phoneValues as string
    set AppleScript's text item delimiters to ""
    set output to output & fullName & "${NAME_DELIM}" & phoneJoined & "${LINE_DELIM}"
  end repeat
  return output
end tell
`;

export async function exportMacContacts(): Promise<readonly ContactEntry[]> {
  let stdout: string;
  try {
    const result = await execFileAsync("osascript", ["-e", APPLESCRIPT], {
      maxBuffer: 32 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/not allowed|not authorized|-1743/i.test(message)) {
      throw new AppleScriptPermissionError();
    }
    throw cause;
  }

  const entries: ContactEntry[] = [];
  for (const line of stdout.split(LINE_DELIM)) {
    if (line.length === 0) continue;
    const [name, phoneJoined] = line.split(NAME_DELIM);
    if (!name) continue;
    const phones = (phoneJoined ?? "")
      .split(PHONE_DELIM)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    entries.push({ name: name.trim(), phones });
  }
  return entries;
}
