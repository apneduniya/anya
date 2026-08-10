/**
 * The structured-output schema for domain/role matching — the *only* thing
 * the LLM does in this pipeline (ADR 0009). Phone numbers are deterministic
 * (`../phone.ts`); social handles are direct column reads (the sheet has one
 * column per platform, `config.directorySync.socialColumns`); name/bio need
 * no semantic matching, just a trim. Domain and role-tier text are the one
 * genuinely fuzzy problem — free text like "Web3 Lead" / "web3-lead" / "Lead
 * – Web3" all meaning the same configured tier.
 *
 * Built dynamically per call from the organization's *actual* domain and
 * tier slugs (`buildMatchSchema`) — a `z.enum` of real values, not a bare
 * string. This is the mechanism, not a convention, that makes "the model
 * cannot invent a domain that doesn't exist" true: Claude's structured
 * outputs reject a response that doesn't validate against the schema
 * (verified: `client.messages.parse()` + `zodOutputFormat` validates
 * client-side and exposes `parsed_output`).
 */
import { z } from "zod";

/**
 * `z.enum` needs a non-empty tuple for literal typing. An organization with
 * no domains/tiers seeded yet (agents/architecture/directory-sync.md case 12)
 * is a normal state, not an error — every match is simply forced to `null`
 * rather than the schema being unbuildable.
 */
function slugEnumOrNull(slugs: readonly string[]) {
  if (slugs.length === 0) return z.null();
  return z.enum(slugs as [string, ...string[]]).nullable();
}

export function buildMatchSchema(
  domainSlugs: readonly string[],
  roleTierSlugs: readonly string[],
) {
  return z.object({
    matches: z.array(
      z.object({
        rowNumber: z.number().int().positive(),
        domainSlug: slugEnumOrNull(domainSlugs),
        roleTierSlug: slugEnumOrNull(roleTierSlugs),
        /** "low" is treated identically to "no match" downstream — a
         * plausible-looking wrong guess is worse than one extra flagged row. */
        confidence: z.enum(["high", "low"]),
        /** Populated when either slug is null, or confidence is "low" — a short
         * human-readable reason, e.g. "role text 'Volunteer' doesn't match any
         * configured tier". */
        issue: z.string().nullable(),
      }),
    ),
  });
}

export type MatchSchema = ReturnType<typeof buildMatchSchema>;
export type RowMatch = z.infer<MatchSchema>["matches"][number];
