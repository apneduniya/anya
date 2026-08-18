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
    expect(() =>
      assertValidRoleTierRanks(profile([tier("member")])),
    ).not.toThrow();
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
    expect(() =>
      assertValidRoleTierRanks(profile([tier("core", 10.5)])),
    ).toThrow(ConfigError);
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
      assertValidRoleTierRanks(
        profile([tier("core", Number.POSITIVE_INFINITY)]),
      ),
    ).toThrow(ConfigError);
  });

  it("rejects a rank of the wrong runtime type entirely, simulating scripts/seed-organization.ts's blind cast from an untyped module", () => {
    const badProfile = profile([
      {
        slug: "core",
        name: "Core",
        capabilities: {},
        rank: "10" as unknown as number,
      },
    ]);
    expect(() => assertValidRoleTierRanks(badProfile)).toThrow(ConfigError);
  });

  it("rejects a bigint rank with a ConfigError naming it as a bigint, rather than crashing on JSON.stringify", () => {
    // JSON.stringify throws TypeError on a top-level BigInt — regression
    // coverage for a real bug found in code review (2026-08-18): the
    // message-building line itself used to crash before ever reaching
    // `throw new ConfigError(...)`, discarding every other collected issue.
    const badProfile = profile([
      {
        slug: "core",
        name: "Core",
        capabilities: {},
        rank: 10n as unknown as number,
      },
    ]);
    let error: unknown;
    try {
      assertValidRoleTierRanks(badProfile);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("bigint");
  });

  it("distinguishes NaN from Infinity from -Infinity from a real null in the thrown message", () => {
    // JSON.stringify collapses all four into the identical string "null" —
    // regression coverage for a real bug found in code review (2026-08-18).
    // (Caught in the same review: an earlier version of this test asserted
    // on NaN/Infinity/-Infinity only, despite its own name and comment
    // promising a real `null` case too — fixed to actually include one.)
    function messageFor(rank: number): string {
      try {
        assertValidRoleTierRanks(profile([tier("core", rank)]));
        throw new Error("expected assertValidRoleTierRanks to throw");
      } catch (error) {
        return (error as Error).message;
      }
    }
    const nan = messageFor(Number.NaN);
    const posInf = messageFor(Number.POSITIVE_INFINITY);
    const negInf = messageFor(Number.NEGATIVE_INFINITY);
    const realNull = messageFor(null as unknown as number);
    expect(nan).toContain("NaN");
    expect(posInf).toContain("Infinity");
    expect(posInf).not.toContain("-Infinity");
    expect(negInf).toContain("-Infinity");
    expect(realNull).toContain("null");
    expect(new Set([nan, posInf, negInf, realNull]).size).toBe(4);
  });

  it("flags a boxed Number object without a self-contradictory message", () => {
    // Deliberately constructing the boxed form JSON.stringify would
    // otherwise silently unwrap to its bare primitive value.
    const boxed = new Number(50) as unknown as number;
    const badProfile = profile([
      { slug: "core", name: "Core", capabilities: {}, rank: boxed },
    ]);
    try {
      assertValidRoleTierRanks(badProfile);
      throw new Error("expected assertValidRoleTierRanks to throw");
    } catch (error) {
      const message = (error as Error).message;
      // The old behaviour ("must be a whole number, got 50") reads as
      // self-contradictory — 50 plainly is a whole number. The message must
      // name the real defect (a boxed, non-primitive value) instead.
      expect(message.toLowerCase()).toMatch(/boxed|not a primitive/);
    }
  });

  it("throws ConfigError, never a raw Error, for an adversarial object whose toJSON/toString/valueOf all throw", () => {
    // Regression coverage for a real bug found in a second-pass code review
    // (2026-08-18): the first version of describeInvalidRank's fallback was
    // `try { JSON.stringify(value) ?? String(value) } catch { return
    // String(value) }` — for an object engineered to throw from every
    // conversion path, JSON.stringify threw (caught), and the fallback
    // String(value) then threw too, escaping uncaught as a raw Error instead
    // of the ConfigError this whole function exists to guarantee.
    const toxic = {
      toJSON() {
        throw new Error("toJSON boom");
      },
      toString() {
        throw new Error("toString boom");
      },
      valueOf() {
        throw new Error("valueOf boom");
      },
    };
    const badProfile = profile([
      {
        slug: "core",
        name: "Core",
        capabilities: {},
        rank: toxic as unknown as number,
      },
    ]);
    let error: unknown;
    try {
      assertValidRoleTierRanks(badProfile);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
  });

  it("throws ConfigError, never a raw Error, for a Proxy whose getPrototypeOf trap throws", () => {
    // Regression coverage for the same second-pass review: `value instanceof
    // Number` internally invokes [[GetPrototypeOf]], which a Proxy can make
    // throw — escaping uncaught before describeInvalidRank's own try/catch
    // (added for the toxic-object case above) even had a chance to run.
    const evilProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("proto boom");
        },
      },
    );
    const badProfile = profile([
      {
        slug: "core",
        name: "Core",
        capabilities: {},
        rank: evilProxy as unknown as number,
      },
    ]);
    let error: unknown;
    try {
      assertValidRoleTierRanks(badProfile);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
  });

  it("throws ConfigError, never a raw Error, for an object that is instanceof Number without a genuine boxed value", () => {
    // Regression coverage found by an independent finder angle in the same
    // second-pass review: `Object.setPrototypeOf({}, Number.prototype)`
    // passes `value instanceof Number` (instanceof only walks the prototype
    // chain) but has no internal [[NumberData]] slot, so `value.valueOf()`
    // throws `TypeError: Number.prototype.valueOf requires that 'this' be a
    // Number` — a different mechanism than the Proxy case above (prototype
    // spoofing vs. a trap), independently confirmed to already be covered by
    // the same whole-body try/catch.
    const fakeBoxedNumber = Object.setPrototypeOf({}, Number.prototype);
    const badProfile = profile([
      {
        slug: "core",
        name: "Core",
        capabilities: {},
        rank: fakeBoxedNumber as unknown as number,
      },
    ]);
    let error: unknown;
    try {
      assertValidRoleTierRanks(badProfile);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
  });

  it("rejects a negative rank, per the documented '0 is the floor' invariant", () => {
    expect(() =>
      assertValidRoleTierRanks(profile([tier("top_lead", -1)])),
    ).toThrow(ConfigError);
  });

  it("rejects a rank one past the int4 ceiling — the overflow case Number.isInteger alone would miss", () => {
    expect(() =>
      assertValidRoleTierRanks(
        profile([tier("member", ROLE_TIER_RANK_MAX + 1)]),
      ),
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
    expect(findDuplicateRoleTierRanks(profile([tier("top_lead", 10)]))).toEqual(
      [],
    );
  });

  it("reports nothing for an empty roleTiers array", () => {
    expect(findDuplicateRoleTierRanks(profile([]))).toEqual([]);
  });

  it("reports nothing when every tier has a distinct rank", () => {
    expect(
      findDuplicateRoleTierRanks(
        profile([
          tier("top_lead", 10),
          tier("domain_lead", 20),
          tier("member", 40),
        ]),
      ),
    ).toEqual([]);
  });

  it("reports two tiers sharing an explicit rank", () => {
    expect(
      findDuplicateRoleTierRanks(
        profile([tier("domain_lead", 20), tier("core", 20)]),
      ),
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
