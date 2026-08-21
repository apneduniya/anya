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
    const reason = looksLikeConnectionPooler(neonPooled);

    expect(reason).not.toBeNull();
    expect(reason).toContain("-pooler");
  });

  it("accepts Neon's direct endpoint — the same URL without `-pooler`", () => {
    expect(looksLikeConnectionPooler(neonDirect)).toBeNull();
  });

  it("rejects PgBouncer's conventional port", () => {
    expect(looksLikeConnectionPooler("postgresql://u:p@db.internal:6432/anya")).toContain("6432");
  });

  it("accepts the ordinary Postgres port", () => {
    expect(looksLikeConnectionPooler("postgresql://u:p@db.internal:5432/anya")).toBeNull();
  });

  it("matches the host shape, not the word — a host merely containing 'pooler' is fine", () => {
    // A substring check would have blocked these, and a false positive here is
    // a deployment that cannot boot at all.
    expect(looksLikeConnectionPooler("postgresql://u:p@pooler.example.com/anya")).toBeNull();
    expect(looksLikeConnectionPooler("postgresql://u:p@my-pooler-db.example.com/anya")).toBeNull();
  });

  it("stays out of the way of a URL it cannot parse — config owns validation", () => {
    expect(looksLikeConnectionPooler("not a url")).toBeNull();
  });
});
