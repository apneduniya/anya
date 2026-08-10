/**
 * Deterministic phone normalisation — a solved problem, so it stays out of
 * the LLM normalisation pass entirely (ADR 0009: reserve the model for
 * genuinely fuzzy matching only). `/max` (not the bare/`/min` import) is used
 * deliberately: the default `min` metadata makes `.isValid()` a length-only
 * check, which would silently accept a same-length-but-wrong-pattern number.
 * Bundle size is irrelevant here — this runs in a backend script, never a
 * browser.
 *
 * Load-bearing naming trap, verified against the installed package's own
 * `.d.ts` (not assumed from memory): `libphonenumber-js/max` exports a
 * **named** `parsePhoneNumber` that throws on unparseable input, and a
 * **default** export (aliased to `parsePhoneNumberFromString`) that returns
 * `undefined` instead. Importing the named one here would make every
 * malformed sheet row crash the sync — the default import is the one this
 * module actually wants, renamed on import so that mistake can't recur.
 */
import parsePhoneNumberFromString, {
  getCountries,
  type CountryCode,
} from "libphonenumber-js/max";

export interface NormalisedPhone {
  readonly e164: string;
  readonly country: string | undefined;
}

/** `CountryCode` is a type, not a runtime value — `getCountries()` is the
 * library's own real, current list. A shape check like `/^[A-Z]{2}$/` would
 * accept "XX", which is two uppercase letters and not a country. */
const VALID_COUNTRY_CODES: ReadonlySet<string> = new Set(getCountries());

function isCountryCode(value: string): value is CountryCode {
  return VALID_COUNTRY_CODES.has(value);
}

/**
 * Never throws — the default export is the non-throwing variant (see header
 * note) — so bulk ingestion code can call this on every row without a
 * try/catch. `undefined` covers empty strings, "N/A", a name typed into the
 * phone column, and anything else with no extractable number.
 */
export function normalisePhone(
  raw: string,
  defaultCountry: string,
): NormalisedPhone | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (!isCountryCode(defaultCountry)) {
    throw new Error(
      `"${defaultCountry}" is not a recognised ISO country code — check DIRECTORY_DEFAULT_COUNTRY`,
    );
  }

  const parsed = parsePhoneNumberFromString(trimmed, { defaultCountry });
  if (!parsed || !parsed.isValid()) return undefined;

  return { e164: parsed.number, country: parsed.country };
}
