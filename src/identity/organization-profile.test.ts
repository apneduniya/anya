import { describe, expect, it } from "vitest";
import { ConfigError } from "../lib/errors.js";
import {
  assertValidRoleTierRanks,
  findDuplicateRoleTierRanks,
  ROLE_TIER_RANK_MAX,
  type OrganizationProfile,
  type RoleTierProfile,
} from "./organization-profile.js";

function tier(slug: string, rank?: number): RoleTierProfile {
  return {
    slug,
    name: slug,
    capabilities: {},
    ...(rank === undefined ? {} : { rank }),
  };
}

function profile(roleTiers: readonly RoleTierProfile[]): OrganizationProfile {
  return {
    slug: "test-org",
    name: "Test Org",
    timezone: "Asia/Kolkata",
    domains: [],
    roleTiers,
  };
}

describe("assertValidRoleTierRanks", () => {
  it("accepts a tier with no rank at all", () => {
    expect(() => assertValidRoleTierRanks(profile([tier("member")]))).not.toThrow();
  });

  it("accepts rank 0, the documented most-senior boundary", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("top_lead", 0)])),
    ).not.toThrow();
  });

  it("accepts rank at the int4 ceiling", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("member", ROLE_TIER_RANK_MAX)])),
    ).not.toThrow();
  });

  it("accepts an empty roleTiers array", () => {
    expect(() => assertValidRoleTierRanks(profile([]))).not.toThrow();
  });

  it("rejects a decimal rank, naming the tier slug and value", () => {
    expect(() => assertValidRoleTierRanks(profile([tier("core", 10.5)]))).toThrow(
      ConfigError,
    );
    try {
      assertValidRoleTierRanks(profile([tier("core", 10.5)]));
    } catch (error) {
      expect((error as Error).message).toContain("roleTiers.core.rank");
      expect((error as Error).message).toContain("10.5");
    }
  });

  it("rejects NaN", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("core", Number.NaN)])),
    ).toThrow(ConfigError);
  });

  it("rejects Infinity", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("core", Number.POSITIVE_INFINITY)])),
    ).toThrow(ConfigError);
  });

  it("rejects a rank of the wrong runtime type entirely, simulating scripts/seed-organization.ts's blind cast from an untyped module", () => {
    const badProfile = profile([
      { slug: "core", name: "Core", capabilities: {}, rank: "10" as unknown as number },
    ]);
    expect(() => assertValidRoleTierRanks(badProfile)).toThrow(ConfigError);
  });

  it("rejects a negative rank, per the documented '0 is the floor' invariant", () => {
    expect(() => assertValidRoleTierRanks(profile([tier("top_lead", -1)]))).toThrow(
      ConfigError,
    );
  });

  it("rejects a rank one past the int4 ceiling — the overflow case Number.isInteger alone would miss", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("member", ROLE_TIER_RANK_MAX + 1)])),
    ).toThrow(ConfigError);
  });

  it("collects every bad tier into one thrown message, not just the first", () => {
    const badProfile = profile([tier("core", 10.5), tier("member", -1)]);
    try {
      assertValidRoleTierRanks(badProfile);
      throw new Error("expected assertValidRoleTierRanks to throw");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("roleTiers.core.rank");
      expect(message).toContain("roleTiers.member.rank");
    }
  });
});

describe("findDuplicateRoleTierRanks", () => {
  it("reports nothing for a single tier", () => {
    expect(findDuplicateRoleTierRanks(profile([tier("top_lead", 10)]))).toEqual([]);
  });

  it("reports nothing for an empty roleTiers array", () => {
    expect(findDuplicateRoleTierRanks(profile([]))).toEqual([]);
  });

  it("reports nothing when every tier has a distinct rank", () => {
    expect(
      findDuplicateRoleTierRanks(
        profile([tier("top_lead", 10), tier("domain_lead", 20), tier("member", 40)]),
      ),
    ).toEqual([]);
  });

  it("reports two tiers sharing an explicit rank", () => {
    expect(
      findDuplicateRoleTierRanks(profile([tier("domain_lead", 20), tier("core", 20)])),
    ).toEqual([{ rank: 20, tierSlugs: ["domain_lead", "core"] }]);
  });

  it("reports three tiers sharing an explicit rank as one group", () => {
    const result = findDuplicateRoleTierRanks(
      profile([tier("a", 20), tier("b", 20), tier("c", 20)]),
    );
    expect(result).toEqual([{ rank: 20, tierSlugs: ["a", "b", "c"] }]);
  });

  it("reports two separate duplicate pairs in the same profile independently", () => {
    const result = findDuplicateRoleTierRanks(
      profile([tier("a", 10), tier("b", 10), tier("c", 20), tier("d", 20)]),
    );
    expect(result).toEqual(
      expect.arrayContaining([
        { rank: 10, tierSlugs: ["a", "b"] },
        { rank: 20, tierSlugs: ["c", "d"] },
      ]),
    );
    expect(result).toHaveLength(2);
  });

  it("treats two tiers that both omit rank as a tie, since both get the same DB default", () => {
    expect(
      findDuplicateRoleTierRanks(profile([tier("core"), tier("member")])),
    ).toEqual([{ rank: 100, tierSlugs: ["core", "member"] }]);
  });

  it("treats an explicit rank equal to the default as a tie with an omitted-rank tier", () => {
    expect(
      findDuplicateRoleTierRanks(profile([tier("core", 100), tier("member")])),
    ).toEqual([{ rank: 100, tierSlugs: ["core", "member"] }]);
  });
});
