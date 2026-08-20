/**
 * Resolves a WhatsApp export's sender display names to a real E.164 phone
 * number, so a historical message can be attributed to a `contacts.jid`.
 *
 * WhatsApp's text export only ever shows the *name* it already resolved
 * against the exporting phone's own address book — never the number, even
 * for a saved contact with several numbers on file. That means:
 *   - A name matching exactly one Contacts phone number resolves cleanly.
 *   - A name matching a contact with *several* numbers is genuinely
 *     ambiguous from the export alone (which of their numbers is their
 *     WhatsApp one?) and is never guessed — same "exact match or refuse"
 *     discipline `identity/roles-repository.ts`'s `resolvePersonTargetByName`
 *     already applies for the identical reason. It's reported as unresolved
 *     so the caller can supply a manual override instead.
 *   - A sender name that is *itself* phone-number-shaped (WhatsApp shows the
 *     raw number for anyone not in the exporter's address book) is resolved
 *     directly, with no Contacts lookup needed at all.
 *   - An explicit override map always wins over both, for exactly the two
 *     cases above plus "this person uses a different name in Contacts than
 *     in the group."
 */
import { normalisePhone } from "../lib/phone.js";
import type { ContactEntry } from "./macos-contacts.js";

export interface ResolvedName {
  readonly e164: string;
  /** How this name was resolved — surfaced only as a count in the caller's
   * summary output, never alongside the name or number itself. */
  readonly via: "override" | "raw-number" | "contacts";
}

export type NameResolutionOutcome =
  | { readonly ok: true; readonly resolved: ResolvedName }
  | { readonly ok: false; readonly reason: "ambiguous" | "not_found" };

function normaliseKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export class NameResolver {
  private readonly byName = new Map<string, string[]>();
  private readonly overrides: ReadonlyMap<string, string>;
  private readonly defaultCountry: string;

  constructor(
    contacts: readonly ContactEntry[],
    overrides: Readonly<Record<string, string>>,
    defaultCountry: string,
  ) {
    this.defaultCountry = defaultCountry;
    this.overrides = new Map(
      Object.entries(overrides).map(([name, number]) => [
        normaliseKey(name),
        number,
      ]),
    );
    for (const contact of contacts) {
      const key = normaliseKey(contact.name);
      const numbers = contact.phones
        .map((p) => normalisePhone(p, defaultCountry)?.e164)
        .filter((e164): e164 is string => e164 !== undefined);
      // Distinct numbers only — the same number saved twice on one contact
      // card is not real ambiguity.
      const existing = this.byName.get(key) ?? [];
      this.byName.set(key, [...new Set([...existing, ...numbers])]);
    }
  }

  resolve(senderName: string): NameResolutionOutcome {
    const key = normaliseKey(senderName);

    const override = this.overrides.get(key);
    if (override) {
      const parsed = normalisePhone(override, this.defaultCountry);
      if (!parsed) return { ok: false, reason: "not_found" };
      return { ok: true, resolved: { e164: parsed.e164, via: "override" } };
    }

    // WhatsApp shows the raw number as the "name" for anyone not saved in
    // the exporting phone's address book — try this before Contacts.
    const asRawNumber = normalisePhone(senderName, this.defaultCountry);
    if (asRawNumber) {
      return {
        ok: true,
        resolved: { e164: asRawNumber.e164, via: "raw-number" },
      };
    }

    const numbers = this.byName.get(key);
    if (!numbers || numbers.length === 0)
      return { ok: false, reason: "not_found" };
    if (numbers.length > 1) return { ok: false, reason: "ambiguous" };
    const [only] = numbers;
    if (!only) return { ok: false, reason: "not_found" };
    return { ok: true, resolved: { e164: only, via: "contacts" } };
  }
}
