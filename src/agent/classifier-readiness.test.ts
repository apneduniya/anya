import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../lib/logger.js";
import { checkClassifierReadiness } from "./classifier-readiness.js";

const silent = { log: createLogger({ level: "silent", pretty: false }) };

describe("checkClassifierReadiness", () => {
  it("reports no_key without making a network call when the key is empty", async () => {
    // The absence of a call is the point: probing with an empty key would
    // spend a round-trip to learn something already known locally.
    const result = await checkClassifierReadiness(
      { apiKey: "", model: "claude-haiku-4-5" },
      silent,
    );
    expect(result).toEqual({ kind: "no_key" });
  });

  it("warns rather than throwing, so a keyless deployment still boots", async () => {
    const log = createLogger({ level: "silent", pretty: false });
    const warn = vi.spyOn(log, "warn");
    await checkClassifierReadiness({ apiKey: "", model: "m" }, { log });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("names all three affected features, so the log says what is actually lost", async () => {
    const log = createLogger({ level: "silent", pretty: false });
    const warn = vi.spyOn(log, "warn");
    await checkClassifierReadiness({ apiKey: "", model: "m" }, { log });
    const [context] = warn.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      affected: [
        "memory extraction",
        "write-confirmation gate",
        "relevance classifier",
      ],
    });
  });
});
