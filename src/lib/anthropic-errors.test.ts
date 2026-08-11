import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { toVendorError } from "./anthropic-errors.js";

describe("toVendorError", () => {
  it("classifies AuthenticationError as unauthorized, not retryable", () => {
    const cause = new Anthropic.AuthenticationError(
      401,
      {},
      "bad key",
      new Headers(),
    );
    const err = toVendorError(cause, {});
    expect(err.vendor).toBe("anthropic");
    expect(err.failure).toBe("unauthorized");
    expect(err.retryable).toBe(false);
  });

  it("classifies RateLimitError as rate_limited, retryable", () => {
    const cause = new Anthropic.RateLimitError(
      429,
      {},
      "slow down",
      new Headers(),
    );
    const err = toVendorError(cause, {});
    expect(err.failure).toBe("rate_limited");
    expect(err.retryable).toBe(true);
  });

  it("classifies NotFoundError as not_found", () => {
    const cause = new Anthropic.NotFoundError(
      404,
      {},
      "no such model",
      new Headers(),
    );
    expect(toVendorError(cause, {}).failure).toBe("not_found");
  });

  it("classifies BadRequestError and UnprocessableEntityError as schema_mismatch", () => {
    expect(
      toVendorError(
        new Anthropic.BadRequestError(400, {}, "bad request", new Headers()),
        {},
      ).failure,
    ).toBe("schema_mismatch");
    expect(
      toVendorError(
        new Anthropic.UnprocessableEntityError(
          422,
          {},
          "unprocessable",
          new Headers(),
        ),
        {},
      ).failure,
    ).toBe("schema_mismatch");
  });

  it("classifies InternalServerError and APIConnectionError as unavailable, retryable", () => {
    expect(
      toVendorError(
        new Anthropic.InternalServerError(500, {}, "down", new Headers()),
        {},
      ).failure,
    ).toBe("unavailable");
    expect(
      toVendorError(
        new Anthropic.APIConnectionError({ message: "network down" }),
        {},
      ).failure,
    ).toBe("unavailable");
  });

  it("falls back to unknown for an unrecognised failure shape", () => {
    expect(toVendorError(new Error("something else"), {}).failure).toBe(
      "unknown",
    );
    expect(toVendorError("just a string", {}).failure).toBe("unknown");
  });

  it("always carries the given context", () => {
    const err = toVendorError(new Error("x"), { rowCount: 42 });
    expect(err.context).toMatchObject({ rowCount: 42 });
  });
});
