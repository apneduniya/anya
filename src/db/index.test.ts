import { describe, expect, it } from "vitest";
import { looksLikeConnectionPooler } from "./index.js";

/**
 * The boot guard added after the 2026-08-21 outage. Its job is narrow — reject
 * the two pooled-URL shapes this deployment can actually meet — and the tests
 * that matter are the ones pinning it to a *shape* rather than a substring, so
 * an ordinary host that merely contains the word never blocks a real boot.
 */
describe("looksLikeConnectionPooler", () => {
  const neonDirect =
    "postgresql://u:p@ep-withered-surf-az9ib3px.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
  const neonPooled =
    "postgresql://u:p@ep-withered-surf-az9ib3px-pooler.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";

  it("rejects Neon's pooled endpoint and names the host", () => {
    const verdict = looksLikeConnectionPooler(neonPooled);

    expect(verdict.kind).toBe("pooled");
    expect(verdict.kind === "pooled" && verdict.reason).toContain("-pooler");
  });

  it("rejects a MIXED-CASE pooled host, which DNS resolves identically", () => {
    // `new URL` only lowercases the host for *special* schemes, and
    // `postgresql:` is not one — so `.hostname` here really is
    // `Ep-Withered-Surf-Az9ib3px-Pooler.c-3...`, verbatim. A case-sensitive
    // match let this exact URL boot straight onto the pooler; found in review.
    const mixedCase = neonPooled.replace(
      "ep-withered-surf-az9ib3px-pooler",
      "Ep-Withered-Surf-Az9ib3px-Pooler",
    );

    expect(new URL(mixedCase).hostname).toContain("Pooler");
    expect(looksLikeConnectionPooler(mixedCase).kind).toBe("pooled");
  });

  it("accepts Neon's direct endpoint — the same URL without `-pooler`", () => {
    expect(looksLikeConnectionPooler(neonDirect).kind).toBe("direct");
  });

  it("rejects Supabase's pooler host and its transaction-mode port", () => {
    expect(
      looksLikeConnectionPooler(
        "postgresql://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres",
      ).kind,
    ).toBe("pooled");
  });

  it("rejects PgBouncer's conventional port", () => {
    const verdict = looksLikeConnectionPooler("postgresql://u:p@db.internal:6432/anya");

    expect(verdict.kind).toBe("pooled");
    expect(verdict.kind === "pooled" && verdict.reason).toContain("6432");
  });

  it("accepts the ordinary Postgres port", () => {
    expect(looksLikeConnectionPooler("postgresql://u:p@db.internal:5432/anya").kind).toBe("direct");
  });

  it("matches the host shape, not the word — a host merely containing 'pooler' is fine", () => {
    // A substring check would have blocked these, and a false positive here is
    // a deployment that cannot boot at all.
    expect(looksLikeConnectionPooler("postgresql://u:p@pooler.example.com/anya").kind).toBe(
      "direct",
    );
    expect(looksLikeConnectionPooler("postgresql://u:p@my-pooler-db.example.com/anya").kind).toBe(
      "direct",
    );
  });

  it("reports `unknown` — never `direct` — for a URL it cannot parse", () => {
    // `src/config/index.ts` validates that DATABASE_URL is *present*
    // (`z.string().min(1)`), not that it parses, and a libpq keyword string is
    // a legitimate value. Answering "direct" here would be a confident lie;
    // the caller logs the `unknown` instead.
    expect(looksLikeConnectionPooler("not a url").kind).toBe("unknown");
    expect(
      looksLikeConnectionPooler("host=ep-x-pooler.aws.neon.tech port=6432 dbname=anya").kind,
    ).toBe("unknown");
  });
});
