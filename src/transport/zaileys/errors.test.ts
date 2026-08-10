import { ZodError, z } from "zod";
import { describe, expect, it } from "vitest";
import {
  classifyDisconnectFailure,
  createBadSessionCounter,
  toVendorError,
} from "./errors.js";

describe("classifyDisconnectFailure", () => {
  it("classifies fatal reasons as unauthorized", () => {
    expect(classifyDisconnectFailure("logged-out")).toBe("unauthorized");
    expect(classifyDisconnectFailure("connection-replaced")).toBe(
      "unauthorized",
    );
    expect(classifyDisconnectFailure("forbidden")).toBe("unauthorized");
  });

  it("classifies rate-limited as rate_limited, checked before fatal", () => {
    expect(classifyDisconnectFailure("rate-limited")).toBe("rate_limited");
  });

  it("classifies non-fatal reasons as unavailable, including the suspect bad-session", () => {
    expect(classifyDisconnectFailure("connection-closed")).toBe("unavailable");
    expect(classifyDisconnectFailure("connection-lost")).toBe("unavailable");
    expect(classifyDisconnectFailure("restart-required")).toBe("unavailable");
    expect(classifyDisconnectFailure("bad-session")).toBe("unavailable");
    expect(classifyDisconnectFailure("unknown")).toBe("unavailable");
  });
});

describe("toVendorError", () => {
  it("maps a ZodError to schema_mismatch, not retryable", () => {
    const zodError = new ZodError([
      {
        code: "invalid_type",
        expected: "string",
        path: ["senderId"],
        message: "bad",
        input: undefined,
      },
    ]);
    const err = toVendorError(zodError, { event: "message" });
    expect(err.vendor).toBe("zaileys");
    expect(err.failure).toBe("schema_mismatch");
    expect(err.retryable).toBe(false);
    expect(err.cause).toBe(zodError);
  });

  it("maps a real zod parse failure the same way, end to end", () => {
    const schema = z.object({ senderId: z.string() });
    const result = schema.safeParse({ senderId: 42 });
    expect(result.success).toBe(false);
    if (!result.success) {
      const err = toVendorError(result.error, { event: "message" });
      expect(err.failure).toBe("schema_mismatch");
    }
  });

  it("maps a generic thrown error to unknown, preserving the message", () => {
    const err = toVendorError(new Error("socket hung up"), { event: "send" });
    expect(err.failure).toBe("unknown");
    expect(err.message).toBe("socket hung up");
  });

  it("maps a non-Error thrown value without crashing", () => {
    const err = toVendorError("just a string", { event: "send" });
    expect(err.failure).toBe("unknown");
    expect(err.message).toBe("just a string");
  });

  it("always carries the given context", () => {
    const err = toVendorError(new Error("x"), {
      chatId: "abc@g.us",
      event: "message",
    });
    expect(err.context).toMatchObject({ chatId: "abc@g.us", event: "message" });
  });
});

describe("createBadSessionCounter", () => {
  const opts = { threshold: 3, windowMs: 10 * 60 * 1000 };

  it("does not trip below the threshold", () => {
    const counter = createBadSessionCounter(opts);
    const t0 = new Date("2026-01-01T00:00:00Z");
    counter.record(t0);
    counter.record(new Date(t0.getTime() + 1000));
    expect(counter.tripped(new Date(t0.getTime() + 2000))).toBe(false);
  });

  it("trips once the threshold is reached within the window", () => {
    const counter = createBadSessionCounter(opts);
    const t0 = new Date("2026-01-01T00:00:00Z");
    counter.record(t0);
    counter.record(new Date(t0.getTime() + 1000));
    counter.record(new Date(t0.getTime() + 2000));
    expect(counter.tripped(new Date(t0.getTime() + 2000))).toBe(true);
  });

  it("does not trip if occurrences are spread outside the window (this is the process-restart-resets-guards risk, not this counter's job to fix — it only tracks within one process lifetime)", () => {
    const counter = createBadSessionCounter(opts);
    const t0 = new Date("2026-01-01T00:00:00Z");
    counter.record(t0);
    counter.record(new Date(t0.getTime() + 11 * 60 * 1000)); // 11 min later, outside the 10 min window
    counter.record(new Date(t0.getTime() + 12 * 60 * 1000));
    expect(counter.tripped(new Date(t0.getTime() + 12 * 60 * 1000))).toBe(
      false,
    );
  });

  it("prunes old occurrences so an old burst does not combine with a new one to falsely trip", () => {
    const counter = createBadSessionCounter(opts);
    const t0 = new Date("2026-01-01T00:00:00Z");
    counter.record(t0);
    counter.record(new Date(t0.getTime() + 1000));
    // 20 minutes pass — both above should be pruned before this check
    const later = new Date(t0.getTime() + 20 * 60 * 1000);
    counter.record(later);
    expect(counter.tripped(later)).toBe(false);
  });
});
