import { describe, expect, it } from "vitest";
import { toVendorError } from "./errors.js";

describe("toVendorError", () => {
  it("classifies an invalid_grant auth failure as unauthorized, not retryable", () => {
    const err = toVendorError(
      new Error("invalid_grant: Invalid JWT Signature."),
      {
        event: "auth",
      },
    );
    expect(err.vendor).toBe("google-sheets");
    expect(err.failure).toBe("unauthorized");
    expect(err.retryable).toBe(false);
  });

  it("classifies a 403 response as unauthorized (sheet not shared with the service account)", () => {
    const err = toVendorError(
      { response: { status: 403 }, message: "denied" },
      {},
    );
    expect(err.failure).toBe("unauthorized");
  });

  it("classifies a 404 response as not_found (bad spreadsheet id)", () => {
    const err = toVendorError(
      { response: { status: 404 }, message: "gone" },
      {},
    );
    expect(err.failure).toBe("not_found");
  });

  it("classifies a 400 'Unable to parse range' as schema_mismatch (bad tab name)", () => {
    const err = toVendorError(
      new Error("Unable to parse range: BadTab!A1:Z"),
      {},
    );
    expect(err.failure).toBe("schema_mismatch");
  });

  it("classifies a 429 response as rate_limited and retryable", () => {
    const err = toVendorError(
      { response: { status: 429 }, message: "slow down" },
      {},
    );
    expect(err.failure).toBe("rate_limited");
    expect(err.retryable).toBe(true);
  });

  it("classifies a 5xx response as unavailable and retryable", () => {
    const err = toVendorError(
      { response: { status: 503 }, message: "down" },
      {},
    );
    expect(err.failure).toBe("unavailable");
    expect(err.retryable).toBe(true);
  });

  it("falls back to unknown, not retryable, for an unrecognised failure shape", () => {
    const err = toVendorError("just a string", {});
    expect(err.failure).toBe("unknown");
    expect(err.retryable).toBe(false);
  });

  it("always carries the given context", () => {
    const err = toVendorError(new Error("x"), { spreadsheetId: "abc123" });
    expect(err.context).toMatchObject({ spreadsheetId: "abc123" });
  });
});
