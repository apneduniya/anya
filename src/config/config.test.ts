import { describe, expect, it } from "vitest";
import { loadConfig } from "./index.js";

const minimal = {
  DATABASE_URL: "postgresql://u:p@h/db",
  // authMethod defaults to "pairing", which requires a phone number — see the
  // dedicated tests below for the cross-field validation itself.
  WHATSAPP_PHONE_NUMBER: "911234567890",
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

  it("requires a phone number when auth method is pairing (the default)", () => {
    expect(() => loadConfig({ DATABASE_URL: minimal.DATABASE_URL })).toThrow(
      /WHATSAPP_PHONE_NUMBER is required when WHATSAPP_AUTH_METHOD=pairing/,
    );
  });

  it("does not require a phone number under QR auth", () => {
    const config = loadConfig({
      DATABASE_URL: minimal.DATABASE_URL,
      WHATSAPP_AUTH_METHOD: "qr",
    });
    expect(config.whatsapp.authMethod).toBe("qr");
    expect(config.whatsapp.phoneNumber).toBeUndefined();
  });

  it("treats an unset WHATSAPP_GROUP_JID as discovery mode, not a boot failure", () => {
    const config = loadConfig(minimal);
    expect(config.whatsapp.groupJid).toBe("");
  });

  it("rejects a phone number with a leading '+' or non-digit characters", () => {
    expect(() =>
      loadConfig({ ...minimal, WHATSAPP_PHONE_NUMBER: "+91 1234567890" }),
    ).toThrow(/8-15 digits/);
  });

  it("treats an empty WHATSAPP_PHONE_NUMBER the same as unset, not a regex failure", () => {
    expect(() => loadConfig({ ...minimal, WHATSAPP_PHONE_NUMBER: "" })).toThrow(
      /WHATSAPP_PHONE_NUMBER is required/,
    );
  });

  it("defaults the command prefix to '/'", () => {
    expect(loadConfig(minimal).whatsapp.commandPrefix).toBe("/");
  });

  it("rejects an empty command prefix rather than silently matching every message", () => {
    expect(() =>
      loadConfig({ ...minimal, WHATSAPP_COMMAND_PREFIX: "" }),
    ).toThrow();
  });

  it("leaves organizationSlug unset by default — found without being named (ADR 0008)", () => {
    expect(loadConfig(minimal).organizationSlug).toBeUndefined();
  });

  it("treats an empty ORGANIZATION_SLUG the same as unset", () => {
    expect(
      loadConfig({ ...minimal, ORGANIZATION_SLUG: "" }).organizationSlug,
    ).toBeUndefined();
  });
});

/**
 * `KEY=` in a `.env` file loads as `""`, not `undefined`, and `prune()` only
 * strips `undefined` — so a blanked line sailed past zod's `.default()` and
 * became the empty string, or `0` for a coerced number.
 *
 * The worst instance was `ANYA_RELEVANCE_THRESHOLD=`, which yielded `0` while
 * the gate that reads it asks `score >= threshold` — always true. Blanking
 * the line, the ordinary way to unset a variable, silently turned the
 * relevance filter into "reply to everything". `.env.example` ships every one
 * of these keys with a value, so blanking is the natural way to back one out.
 */
describe("a blanked variable means 'use the default', never a degenerate value", () => {
  it.each([
    [
      "ANYA_RELEVANCE_THRESHOLD",
      (c: ReturnType<typeof loadConfig>) => c.relevance.threshold,
      70,
    ],
    [
      "ANYA_RELEVANCE_COOLDOWN_MINUTES",
      (c: ReturnType<typeof loadConfig>) => c.relevance.cooldownMinutes,
      5,
    ],
    [
      "ANYA_RELEVANCE_VOLUME_THRESHOLD",
      (c: ReturnType<typeof loadConfig>) => c.relevance.volumeThreshold,
      30,
    ],
    [
      "ANYA_RELEVANCE_VOLUME_WINDOW_MINUTES",
      (c: ReturnType<typeof loadConfig>) => c.relevance.volumeWindowMinutes,
      60,
    ],
    [
      "ANYA_MAX_PROACTIVE_PER_DAY",
      (c: ReturnType<typeof loadConfig>) => c.safety.maxProactivePerDay,
      3,
    ],
  ])("%s", (key, read, expected) => {
    expect(read(loadConfig({ ...minimal, [key]: "" }))).toBe(expected);
  });

  it.each([
    [
      "CHAPTER_TIMEZONE",
      (c: ReturnType<typeof loadConfig>) => c.chapterTimezone,
      "Asia/Kolkata",
    ],
    [
      "ANYA_MODEL_MAIN",
      (c: ReturnType<typeof loadConfig>) => c.model.main,
      "claude-sonnet-5",
    ],
    [
      "ANYA_MODEL_CHEAP",
      (c: ReturnType<typeof loadConfig>) => c.model.cheap,
      "claude-haiku-4-5-20251001",
    ],
    [
      "WHATSAPP_SESSION_DIR",
      (c: ReturnType<typeof loadConfig>) => c.whatsapp.sessionDir,
      ".wa-session",
    ],
    [
      "DIRECTORY_SHEET_NAME",
      (c: ReturnType<typeof loadConfig>) => c.directorySync.sheetName,
      "Sheet1",
    ],
    [
      "DIRECTORY_COLUMN_ROLE",
      (c: ReturnType<typeof loadConfig>) => c.directorySync.columns.role,
      "Role",
    ],
    [
      "DIRECTORY_COLUMN_NAME",
      (c: ReturnType<typeof loadConfig>) => c.directorySync.columns.name,
      "Name",
    ],
    [
      "DIRECTORY_COLUMN_LINKEDIN",
      (c: ReturnType<typeof loadConfig>) =>
        c.directorySync.socialColumns.linkedin,
      "LinkedIn",
    ],
    [
      "DIRECTORY_DEFAULT_COUNTRY",
      (c: ReturnType<typeof loadConfig>) => c.directorySync.defaultCountry,
      "IN",
    ],
  ])("%s", (key, read, expected) => {
    expect(read(loadConfig({ ...minimal, [key]: "" }))).toBe(expected);
  });

  // 0 does not mean "very permissive", it means the gate is off — and it was
  // reachable by accident. Turning the rule off is what ANYA_RELEVANCE_ENABLED
  // is for.
  it("rejects a relevance threshold of 0, which would disable the gate entirely", () => {
    expect(() =>
      loadConfig({ ...minimal, ANYA_RELEVANCE_THRESHOLD: "0" }),
    ).toThrow(/threshold/);
  });

  it("still rejects a non-numeric value rather than defaulting it away", () => {
    expect(() =>
      loadConfig({ ...minimal, ANYA_RELEVANCE_THRESHOLD: "banana" }),
    ).toThrow();
  });
});
