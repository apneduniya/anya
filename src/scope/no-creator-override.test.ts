/**
 * An architectural guard, not a unit test.
 *
 * Decided 2026-08-12 (plan 0001 §6 Q1): **nobody overrides `private`** — not
 * an organiser, not a Creator. `organizations.creatorContacts` exists purely
 * so Anya may use the "Creator" honorific in her wording
 * (`agents/product/persona.md`, `db/schema.ts:194`: "changes wording only,
 * never what she's permitted to do"), and an audit of the tree on that date
 * confirmed it reaches nothing but `agent/context.ts`'s persona note block.
 *
 * The risk this pins down is drift, not today's code: "presentation-only" is
 * a property that decays silently the first time someone reaches for a
 * convenient `isCreator` check inside an access path, and nothing else in
 * the repo would fail if they did. This test fails instead.
 *
 * Scanning source text rather than asserting on behaviour is deliberate:
 * the invariant is *absence*, and there is no call to make that proves a
 * check is not there. Same spirit as `.oxlintrc.json`'s import-boundary
 * rules, which also enforce "this module may not reach for that" rather
 * than any runtime property.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The files that *decide* access, not the ones that merely carry the column.
 *
 * `identity/organization.ts`, `identity/organization-profile.ts` and
 * `identity/seed-profile.ts` are deliberately absent: loading and seeding
 * `creator_contacts` is their job, and forbidding the word there would
 * forbid the feature rather than the override. The boundary this test draws
 * is between *holding* the value (fine, that is org config) and *branching
 * on it to decide what someone may see* (never).
 *
 * Directories are scanned recursively; a new authorization-critical module
 * belongs on this list.
 */
const AUTHORIZATION_SOURCES = [
  "src/identity/access.ts",
  "src/identity/capabilities.ts",
  "src/scope",
  "src/memory",
  "src/archive",
];

/** Matches `creatorContacts`, `creator_contacts`, `isCreator`. Comments are
 * stripped before matching, so `visible.ts`'s doc comment explaining *why*
 * Creator is not consulted does not trip its own rule. */
const CREATOR_REFERENCE = /creator[_]?[Cc]ontacts|isCreator/;

/** Tests are excluded: this file necessarily contains the very pattern it
 * forbids, and a test asserting an absence is not itself an access path. */
function isScannable(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".test.ts");
}

async function sourceFilesIn(target: string): Promise<string[]> {
  if (!(await stat(target)).isDirectory()) {
    return isScannable(target) ? [target] : [];
  }
  const entries = await readdir(target, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(target, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFilesIn(full)));
    } else if (isScannable(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/** Block comments and line comments removed — prose about the rule is not a
 * violation of it. String literals are intentionally *not* stripped: a
 * column name in a query is exactly the kind of reach this guards against. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("Creator is presentation-only and must never gate visibility", () => {
  it("no access-deciding source references the Creator concept", async () => {
    const offenders: string[] = [];

    for (const target of AUTHORIZATION_SOURCES) {
      for (const file of await sourceFilesIn(target)) {
        const source = stripComments(await readFile(file, "utf8"));
        if (CREATOR_REFERENCE.test(source)) offenders.push(file);
      }
    }

    expect(offenders).toEqual([]);
  });
});
