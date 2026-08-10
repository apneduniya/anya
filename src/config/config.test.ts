import { describe, expect, it } from "vitest";
import { loadConfig } from "./index.js";

const minimal = {
  DATABASE_URL: "postgresql://u:p@h/db",
} satisfies NodeJS.ProcessEnv;

describe("loadConfig", () => {
  it("rejects a missing DATABASE_URL rather than starting half-configured", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
  });

  it("defaults the safety switches ON so a fresh deploy cannot message the group", () => {
    const config = loadConfig(minimal);
    expect(config.safety.dryRun).toBe(true);
    expect(config.safety.shadowMode).toBe(true);
  });

  it("defaults the chapter timezone to IST, not UTC", () => {
    expect(loadConfig(minimal).chapterTimezone).toBe("Asia/Kolkata");
  });

  it("rejects a non-boolean safety switch instead of coercing it to false", () => {
    expect(() => loadConfig({ ...minimal, ANYA_DRY_RUN: "no" })).toThrow(
      /safety.dryRun/,
    );
  });

  it("keeps write-path and read-path credentials in separate objects", () => {
    const config = loadConfig({
      ...minimal,
      X_API_KEY: "w",
      HIKERAPI_KEY: "r",
    });
    expect(config.publish.x.apiKey).toBe("w");
    expect(config.listen.hikerApiKey).toBe("r");
    expect(Object.values(config.listen)).not.toContain("w");
  });
});
