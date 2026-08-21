import { describe, expect, it } from "vitest";
import { assertMockDatabaseIsSeparate } from "./mock-db-safety.js";
import type { Config } from "../src/config/index.js";

function fakeConfig(overrides: Partial<Config>): Config {
  return {
    databaseUrl: "postgresql://real-host/real-db",
    mockDatabaseUrl: undefined,
    ...overrides,
  } as Config;
}

describe("assertMockDatabaseIsSeparate", () => {
  it("throws when MOCK_DATABASE_URL is unset — never silently falls back to DATABASE_URL", () => {
    expect(() => assertMockDatabaseIsSeparate(fakeConfig({}))).toThrow(
      /MOCK_DATABASE_URL is not set/,
    );
  });

  it("throws when MOCK_DATABASE_URL is identical to DATABASE_URL — the exact incident this exists to prevent", () => {
    const url = "postgresql://real-host/real-db";
    expect(() =>
      assertMockDatabaseIsSeparate(fakeConfig({ databaseUrl: url, mockDatabaseUrl: url })),
    ).toThrow(/identical to DATABASE_URL/);
  });

  it("returns the mock URL when it's set and genuinely different", () => {
    const result = assertMockDatabaseIsSeparate(
      fakeConfig({
        databaseUrl: "postgresql://real-host/real-db",
        mockDatabaseUrl: "postgresql://localhost:5433/anya_mock",
      }),
    );
    expect(result).toBe("postgresql://localhost:5433/anya_mock");
  });
});
