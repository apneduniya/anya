import { describe, expect, it } from "vitest";
import { buildMatchSchema } from "./schema.js";

describe("buildMatchSchema", () => {
  it("accepts a match using one of the real domain/tier slugs given", () => {
    const schema = buildMatchSchema(
      ["web3", "design"],
      ["domain_lead", "core"],
    );
    const result = schema.safeParse({
      matches: [
        {
          rowNumber: 2,
          domainSlug: "web3",
          roleTierSlug: "domain_lead",
          confidence: "high",
          issue: null,
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("rejects a domain slug that isn't in the given list — the model cannot invent one", () => {
    const schema = buildMatchSchema(["web3", "design"], ["domain_lead"]);
    const result = schema.safeParse({
      matches: [
        {
          rowNumber: 2,
          domainSlug: "iot",
          roleTierSlug: "domain_lead",
          confidence: "high",
          issue: null,
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("rejects a role-tier slug that isn't in the given list", () => {
    const schema = buildMatchSchema(["web3"], ["domain_lead"]);
    const result = schema.safeParse({
      matches: [
        {
          rowNumber: 2,
          domainSlug: "web3",
          roleTierSlug: "president",
          confidence: "high",
          issue: null,
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("accepts a null match for either slug", () => {
    const schema = buildMatchSchema(["web3"], ["domain_lead"]);
    const result = schema.safeParse({
      matches: [
        {
          rowNumber: 2,
          domainSlug: null,
          roleTierSlug: null,
          confidence: "low",
          issue: "no match",
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("forces every domain match to null when the organization has zero domains configured", () => {
    const schema = buildMatchSchema([], ["domain_lead"]);
    const acceptsNull = schema.safeParse({
      matches: [
        {
          rowNumber: 1,
          domainSlug: null,
          roleTierSlug: "domain_lead",
          confidence: "high",
          issue: null,
        },
      ],
    });
    const rejectsAnyValue = schema.safeParse({
      matches: [
        {
          rowNumber: 1,
          domainSlug: "web3",
          roleTierSlug: "domain_lead",
          confidence: "high",
          issue: null,
        },
      ],
    });
    expect(acceptsNull.success).toBe(true);
    expect(rejectsAnyValue.success).toBe(false);
  });

  it("rejects an invalid confidence value", () => {
    const schema = buildMatchSchema(["web3"], ["domain_lead"]);
    const result = schema.safeParse({
      matches: [
        {
          rowNumber: 1,
          domainSlug: "web3",
          roleTierSlug: "domain_lead",
          confidence: "medium",
          issue: null,
        },
      ],
    });
    expect(result.success).toBe(false);
  });
});
