import { describe, expect, it } from "vitest";
import { toJid } from "../transport/jid.js";
import { combineRowsWithMatches } from "./matched-row.js";
import type { ParsedRow } from "./row.js";
import type { RowMatch } from "./llm/index.js";

const priya = toJid("919876500001@s.whatsapp.net");

function parsedRow(overrides: Partial<ParsedRow> = {}): ParsedRow {
  return {
    rowNumber: 2,
    contactJid: priya,
    displayName: "Priya",
    domainText: "Web3",
    roleText: "Domain Lead",
    bio: null,
    socials: {},
    rawSourceData: {},
    ...overrides,
  };
}

function match(overrides: Partial<RowMatch> = {}): RowMatch {
  return {
    rowNumber: 2,
    domainSlug: "web3",
    roleTierSlug: "domain_lead",
    confidence: "high",
    issue: null,
    ...overrides,
  };
}

describe("combineRowsWithMatches", () => {
  it("carries a clean high-confidence match through untouched", () => {
    const result = combineRowsWithMatches([parsedRow()], [match()]);
    expect(result[0]).toMatchObject({
      domainSlug: "web3",
      roleTierSlug: "domain_lead",
      needsReview: false,
      reviewReason: null,
    });
  });

  it("treats a blank domain text with a null match as an intentional org-wide role, not a flag", () => {
    const result = combineRowsWithMatches(
      [parsedRow({ domainText: "", roleText: "Top Lead" })],
      [match({ domainSlug: null, roleTierSlug: "core" })],
    );
    expect(result[0]).toMatchObject({
      domainSlug: null,
      roleTierSlug: "core",
      needsReview: false,
      reviewReason: null,
    });
  });

  it("flags non-blank domain text that the model genuinely could not match", () => {
    const result = combineRowsWithMatches(
      [parsedRow({ domainText: "Blockchain" })],
      [match({ domainSlug: null })],
    );
    expect(result[0]?.needsReview).toBe(true);
    expect(result[0]?.reviewReason).toContain(
      'domain text "Blockchain" didn\'t match any configured domain',
    );
  });

  it("flags non-blank role text that the model genuinely could not match", () => {
    const result = combineRowsWithMatches(
      [parsedRow({ roleText: "Grand Wizard" })],
      [match({ roleTierSlug: null })],
    );
    expect(result[0]?.needsReview).toBe(true);
    expect(result[0]?.reviewReason).toContain(
      'role text "Grand Wizard" didn\'t match any configured tier',
    );
  });

  it("treats blank role text with a null match as no role, not a flag", () => {
    const result = combineRowsWithMatches(
      [parsedRow({ roleText: "" })],
      [match({ roleTierSlug: null })],
    );
    expect(result[0]).toMatchObject({ roleTierSlug: null, needsReview: false });
  });

  it("flags a low-confidence match and surfaces the model's own issue text", () => {
    const result = combineRowsWithMatches(
      [parsedRow()],
      [
        match({
          confidence: "low",
          issue: "could be Web3 or Design, name overlaps both teams",
        }),
      ],
    );
    expect(result[0]?.needsReview).toBe(true);
    expect(result[0]?.reviewReason).toBe(
      "could be Web3 or Design, name overlaps both teams",
    );
  });

  it("combines multiple reasons when both domain and role are unmatched", () => {
    const result = combineRowsWithMatches(
      [parsedRow({ domainText: "Blockchain", roleText: "Grand Wizard" })],
      [match({ domainSlug: null, roleTierSlug: null })],
    );
    expect(result[0]?.reviewReason).toContain("Blockchain");
    expect(result[0]?.reviewReason).toContain("Grand Wizard");
    expect(result[0]?.reviewReason).toContain(";");
  });

  it("flags a row the model dropped entirely, rather than crashing", () => {
    const result = combineRowsWithMatches([parsedRow({ rowNumber: 7 })], []);
    expect(result[0]).toMatchObject({
      domainSlug: null,
      roleTierSlug: null,
      needsReview: true,
      reviewReason: "no match returned by the model for this row",
    });
  });

  it("matches rows to their corresponding row by rowNumber, not by array order", () => {
    const rowA = parsedRow({ rowNumber: 2, domainText: "Web3" });
    const rowB = parsedRow({ rowNumber: 3, domainText: "Design" });
    const matchA = match({ rowNumber: 2, domainSlug: "web3" });
    const matchB = match({ rowNumber: 3, domainSlug: "design" });
    // Matches passed in reverse order — result must still line up by rowNumber.
    const result = combineRowsWithMatches([rowA, rowB], [matchB, matchA]);
    expect(result[0]).toMatchObject({ rowNumber: 2, domainSlug: "web3" });
    expect(result[1]).toMatchObject({ rowNumber: 3, domainSlug: "design" });
  });
});
